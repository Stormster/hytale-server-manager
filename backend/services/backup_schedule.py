"""
Scheduled backups: per-instance schedule, retention, and the backup-before-update toggle.

Design (see the PR "Scheduled backups with retention and backup-before-update"):

* What a scheduled backup is.
  - Server stopped: a full instance snapshot (the same copy as a manual backup,
    without Server/.cache), typed "scheduled" in backup_info.json. Nothing writes
    the files meanwhile: the instance is held with the "backup" operation
    (services/server.py), so start, restore, delete and rename wait or refuse.
  - Server running: Hytale's own world snapshot (the `backup` console command).
    The server zips its universe itself, so the copy is consistent, which a
    copy of live world files is not. The command only works when the server
    has a backup directory (`--backup-dir` / `--backup-directory`, or
    Backup.Directory in Server/config.json). Without one the run is skipped and
    says why; the manager never copies live world files on a schedule.
    Hytale rotates its backup directory itself (--backup-max-count), so the
    manager's retention never deletes anything there.
* Retention applies to "scheduled" full snapshots only. A backup is deleted only
  when it is outside the newest `keep_last` AND older than `keep_days` days.
  keep_last is at least 1, so the newest scheduled backup is never deleted.
  Retention runs only right after a successful scheduled backup.
* One daemon thread (start_scheduler, from main.py's lifespan) ticks every
  TICK_SECONDS. Backups run one at a time on that thread.
* Next run is computed from the last attempt (or from when the schedule was
  turned on) stored on disk, so it survives backend restarts. After a sleep or a
  long outage a due schedule runs once and the next run is counted from then:
  missed runs are never replayed.
* While an instance is starting, stopping, updating, restoring, being deleted or
  renamed, or still stopping in another manager backend, its due backup is
  deferred (retried on the next tick), not counted as an attempt.
"""

from __future__ import annotations

import json
import os
import re
import sys
import threading
import time
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta, tzinfo
from typing import Any, Optional

from config import SERVER_DIR
from services import backup as bk
from services import server as server_svc
from services import settings as settings_svc
from utils.atomic_io import atomic_write_json
from utils.paths import resolve_instance_by_name

# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------

MODES = ("off", "interval", "daily")
INTERVAL_HOURS_MIN = 1
INTERVAL_HOURS_MAX = 168
KEEP_LAST_MIN = 1
KEEP_LAST_MAX = 1000
KEEP_DAYS_MIN = 0
KEEP_DAYS_MAX = 3650

# Off for every instance until the user turns a schedule on. backup_before_update
# is on: pre-update backups were always taken before this setting existed.
DEFAULT_SETTINGS: dict[str, Any] = {
    "mode": "off",
    "interval_hours": 24,
    "daily_time": "03:00",
    "keep_last": 10,
    "keep_days": 7,
    "backup_before_update": True,
}

_TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")

# The fields that decide when the schedule fires. Changing one restarts the
# schedule's clock (see set_settings).
_TIMING_FIELDS = ("mode", "interval_hours", "daily_time")


def _int_in_range(field: str, value: Any, lo: int, hi: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{field} must be a whole number between {lo} and {hi}.")
    if not lo <= value <= hi:
        raise ValueError(f"{field} must be between {lo} and {hi}.")
    return value


def validate_settings(update: dict, current: Optional[dict] = None) -> dict:
    """Merge *update* into *current* (defaults when None) and validate.

    Raises ValueError with a user-facing message on the first bad field.
    Unknown fields are refused, so a typo can't silently do nothing.
    """
    merged = dict(DEFAULT_SETTINGS)
    merged.update(current or {})
    unknown = set(update) - set(DEFAULT_SETTINGS)
    if unknown:
        raise ValueError(f"Unknown backup setting(s): {', '.join(sorted(unknown))}.")
    for key, value in update.items():
        if key == "mode":
            if value not in MODES:
                raise ValueError(f"mode must be one of: {', '.join(MODES)}.")
            merged["mode"] = value
        elif key == "interval_hours":
            merged[key] = _int_in_range(key, value, INTERVAL_HOURS_MIN, INTERVAL_HOURS_MAX)
        elif key == "daily_time":
            if not isinstance(value, str) or not _TIME_RE.match(value):
                raise ValueError("daily_time must be HH:MM in 24-hour local time (00:00 to 23:59).")
            merged[key] = value
        elif key == "keep_last":
            merged[key] = _int_in_range(key, value, KEEP_LAST_MIN, KEEP_LAST_MAX)
        elif key == "keep_days":
            merged[key] = _int_in_range(key, value, KEEP_DAYS_MIN, KEEP_DAYS_MAX)
        elif key == "backup_before_update":
            if not isinstance(value, bool):
                raise ValueError("backup_before_update must be true or false.")
            merged[key] = value
    return merged


def get_settings(instance_name: str) -> dict:
    """The instance's backup settings with defaults applied. A stored value that
    is no longer valid falls back to its default (never to "on")."""
    stored = settings_svc.get_instance_backup_settings_raw(instance_name)
    result = dict(DEFAULT_SETTINGS)
    for key, value in stored.items():
        if key not in DEFAULT_SETTINGS:
            continue
        try:
            result = validate_settings({key: value}, result)
        except ValueError:
            continue
    return result


def set_settings(instance_name: str, update: dict) -> dict:
    """Validate and store a partial settings update. Returns the full settings."""
    with _state_lock:
        current = get_settings(instance_name)
        merged = validate_settings(update, current)
        settings_svc.set_instance_backup_settings_raw(instance_name, merged)
        if merged["mode"] != "off" and any(merged[f] != current[f] for f in _TIMING_FIELDS):
            # Turned on or re-timed: count the next run from now, not from a
            # backup taken long ago (which would fire at once).
            _update_state(instance_name, enabled_at=time.time())
    _wake.set()
    return merged


def backup_before_update_enabled(instance_name: Optional[str]) -> bool:
    """True when the updater should back this instance up before updating it."""
    if not instance_name:
        return True
    try:
        return bool(get_settings(instance_name)["backup_before_update"])
    except Exception:
        return True  # unreadable settings: keep the safe default


# ---------------------------------------------------------------------------
# Schedule math (pure; times are epoch seconds)
# ---------------------------------------------------------------------------


def parse_daily_time(value: str) -> tuple[int, int]:
    m = _TIME_RE.match(value or "")
    if not m:
        raise ValueError(f"Invalid daily time {value!r}")
    return int(m.group(1)), int(m.group(2))


def next_daily_run(reference: float, daily_time: str, tz: Optional[tzinfo] = None) -> float:
    """First moment strictly after *reference* when the local clock reads *daily_time*.

    ``tz=None`` uses the system's local time zone (DST handled by the OS). In a
    spring-forward gap the run happens at the same instant shifted by the gap
    (02:30 that doesn't exist runs at 03:30); in a fall-back overlap it runs at
    the first occurrence only.
    """
    hour, minute = parse_daily_time(daily_time)
    local = datetime.fromtimestamp(reference, tz)
    for days in range(3):
        day = local.date() + timedelta(days=days)
        candidate = datetime(day.year, day.month, day.day, hour, minute, tzinfo=tz).timestamp()
        if candidate > reference:
            return candidate
    return reference + 86400.0  # unreachable: one of three days always fits


def compute_next_run(
    settings: dict, state: dict, now: float, tz: Optional[tzinfo] = None
) -> Optional[float]:
    """When the instance's next scheduled backup is due, or None when off.

    Counted from the later of the last attempt and the moment the schedule was
    turned on or re-timed. A reference in the future (the clock went back) is
    treated as now. After a failure the next try comes after at most
    FAILURE_RETRY_SECONDS.
    """
    mode = settings.get("mode")
    if mode not in ("interval", "daily"):
        return None
    last_attempt = _as_float(state.get("last_attempt_at"))
    reference = max(last_attempt or 0.0, _as_float(state.get("enabled_at")) or 0.0)
    if reference <= 0.0 or reference > now:
        reference = now
    if mode == "interval":
        nxt = reference + int(settings["interval_hours"]) * 3600.0
    else:
        nxt = next_daily_run(reference, settings["daily_time"], tz)
    last_result = state.get("last_result") or {}
    if last_attempt and last_result.get("status") == "failed":
        nxt = min(nxt, min(last_attempt, now) + FAILURE_RETRY_SECONDS)
    return nxt


def select_for_deletion(
    items: Sequence[tuple[str, float]], keep_last: int, keep_days: int, now: float
) -> list[str]:
    """Retention: which of *items* ``(key, created_epoch)`` to delete.

    An item is kept when it is among the newest ``keep_last`` OR it is at most
    ``keep_days`` days old. ``keep_days == 0`` means only the count applies.
    ``keep_last`` below 1 is treated as 1: the newest is always kept.
    """
    keep_last = max(1, int(keep_last))
    max_age = max(0, int(keep_days)) * 86400.0
    ordered = sorted(items, key=lambda item: item[1], reverse=True)
    doomed = []
    for index, (key, created) in enumerate(ordered):
        if index < keep_last:
            continue
        if max_age > 0 and now - created <= max_age:
            continue
        doomed.append(key)
    return doomed


def _as_float(value: Any) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value)


# ---------------------------------------------------------------------------
# State on disk: {"version": 1, "instances": {name: {...}}}
#   enabled_at       epoch, when the schedule was turned on or re-timed
#   last_attempt_at  epoch, when the last scheduled backup started (any outcome)
#   last_success_at  epoch, when the last successful one finished
#   last_result      {status, kind, message, backup, started_at, finished_at, deleted}
# ---------------------------------------------------------------------------

STATE_FILE = "backup_schedule_state.json"
_state_lock = threading.RLock()


def _state_path() -> str:
    from utils import appdirs

    return os.path.join(appdirs.data_dir(STATE_FILE), STATE_FILE)


def _load_state_file() -> dict:
    path = _state_path()
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        # Unreadable: start over. Schedules then count from now (no stampede).
        print(f"[backup-schedule] Ignoring unreadable {path}: {exc}", file=sys.stderr, flush=True)
        return {}
    instances = data.get("instances") if isinstance(data, dict) else None
    return dict(instances) if isinstance(instances, dict) else {}


def _write_state_file(instances: dict) -> None:
    atomic_write_json(_state_path(), {"version": 1, "instances": instances})


def get_state(instance_name: str) -> dict:
    with _state_lock:
        entry = _load_state_file().get(instance_name)
        state = dict(entry) if isinstance(entry, dict) else {}
    with _mem_lock:
        mem = _mem_attempts.get(instance_name)
    if mem and (_as_float(mem.get("last_attempt_at")) or 0.0) > (
        _as_float(state.get("last_attempt_at")) or 0.0
    ):
        state.update(mem)
    return state


def _update_state(instance_name: str, **fields: Any) -> dict:
    with _state_lock:
        instances = _load_state_file()
        entry = instances.get(instance_name)
        entry = dict(entry) if isinstance(entry, dict) else {}
        entry.update(fields)
        instances[instance_name] = entry
        _write_state_file(instances)
        return entry


def _forget_in_memory(name: str) -> Optional[dict]:
    with _mem_lock:
        _run_now.discard(name)
        _deferred.pop(name, None)
        return _mem_attempts.pop(name, None)


def rename_state(old_name: str, new_name: str) -> None:
    """Carry the schedule's state across an instance rename."""
    mem = _forget_in_memory(old_name)
    if mem:
        with _mem_lock:
            _mem_attempts[new_name] = mem
    with _state_lock:
        instances = _load_state_file()
        if old_name in instances:
            instances[new_name] = instances.pop(old_name)
            _write_state_file(instances)


def purge_state(name: str) -> None:
    """Drop the schedule's state of a deleted instance."""
    _forget_in_memory(name)
    with _state_lock:
        instances = _load_state_file()
        if name in instances:
            del instances[name]
            _write_state_file(instances)


# ---------------------------------------------------------------------------
# Busy checks
# ---------------------------------------------------------------------------

# A server this young is still booting: Hytale answers `backup` with "wait for boot".
BOOT_GRACE_SECONDS = 120.0
# After an update, leave the instances alone this long: the addon's auto-update
# (and the user) start the updated servers right after it, and start() refuses
# while a scheduled backup copy holds the instance.
POST_UPDATE_GRACE_SECONDS = 300.0


def busy_reason(instance_name: str) -> Optional[str]:
    """Why a backup of this instance must wait now, or None.

    File operations (restore, delete, rename) are excluded by the "backup"
    operation the run holds; this covers everything else.
    """
    from services import updater as updater_svc

    # perform_update sets "" when no instance is active and update-all sets
    # "__update_all__": any non-None value means an update may touch any instance.
    if updater_svc.get_update_in_progress() is not None:
        return "updating"
    finished = updater_svc.get_last_update_finished()
    if (
        finished is not None
        and finished[1] in (instance_name, "__update_all__", "")
        and time.monotonic() - finished[0] < POST_UPDATE_GRACE_SECONDS
    ):
        # Only the updated instance(s) restart and boot after an update.
        return "updating"
    if server_svc.is_stopping_elsewhere(instance_name):
        return "stopping_elsewhere"
    if server_svc.get_stop_progress(instance_name) is not None:
        return "stopping"
    if server_svc.is_process_registered(instance_name) and not server_svc.is_instance_running(
        instance_name
    ):
        return "stopping"  # exited; its worker is cleaning up or relaunching (exit code 8)
    if server_svc.is_starting(instance_name):
        return "starting"
    uptime = server_svc.get_uptime_seconds(instance_name)
    if uptime is not None and uptime < BOOT_GRACE_SECONDS:
        return "starting"
    op = server_svc.get_instance_operation(instance_name)
    if op is not None:
        return {"backup": "backing_up", "restore": "restoring"}.get(op, op)
    return None


# ---------------------------------------------------------------------------
# Hytale world snapshot (server running)
# ---------------------------------------------------------------------------

WORLD_SNAPSHOT_TIMEOUT_SECONDS = 20 * 60.0
WORLD_SNAPSHOT_POLL_SECONDS = 2.0
_BACKUP_DIR_OPTION = "backup-directory"


def backup_dir_from_args(tokens: Sequence[str]) -> Optional[str]:
    """The Hytale backup directory given on a server command line, else None.

    Hytale's option is --backup-directory; its parser (joptsimple) also takes
    any unambiguous prefix, which is why --backup-dir works. Both the
    "--opt value" and "--opt=value" forms are read; the last one wins.
    """
    found: Optional[str] = None
    tokens = list(tokens)
    for index, token in enumerate(tokens):
        if not token.startswith("--backup-d"):
            continue
        name, eq, value = token[2:].partition("=")
        if not _BACKUP_DIR_OPTION.startswith(name):
            continue
        if eq:
            found = value or None
        elif index + 1 < len(tokens):
            found = tokens[index + 1]
    return found


def _backup_dir_from_config(server_dir: str) -> Optional[str]:
    """Backup.Directory from Server/config.json (Hytale's own config), else None."""
    try:
        with open(os.path.join(server_dir, "config.json"), encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    for key, section in data.items():
        if str(key).lower() == "backup" and isinstance(section, dict):
            for inner, value in section.items():
                if str(inner).lower() == "directory" and isinstance(value, str) and value.strip():
                    return value.strip()
    return None


def world_backup_dir(instance_name: str) -> Optional[str]:
    """Absolute folder the running server writes `backup` snapshots to, else None.

    Read from the running process's command line (what the server actually
    uses), else from the instance's startup arguments, else Server/config.json.
    Relative paths are relative to the Server folder (the server's working dir).
    """
    server_dir = resolve_instance_by_name(instance_name, SERVER_DIR)
    if not server_dir:
        return None
    tokens = server_svc.get_running_command(instance_name)
    if tokens is None:
        args = settings_svc.get_instance_server_settings_for(instance_name).get("startup_args", [])
        tokens = [part for arg in args or [] for part in str(arg).split()]
    value = backup_dir_from_args(tokens) or _backup_dir_from_config(server_dir)
    if not value:
        return None
    return os.path.normpath(os.path.join(server_dir, value))


def _zip_names(folder: str) -> set[str]:
    try:
        return {n for n in os.listdir(folder) if n.lower().endswith(".zip")}
    except OSError:
        return set()


def _server_pid(instance_name: str) -> Optional[int]:
    with server_svc._server_lock:
        entry = server_svc._server_processes.get(instance_name)
        return entry.process.pid if entry is not None else None


def _take_world_snapshot(instance_name: str, folder: str) -> tuple[bool, str, Optional[str]]:
    """Send `backup` and wait for Hytale's new snapshot zip. (ok, message, file name)."""
    before = _zip_names(folder)
    pid = _server_pid(instance_name)
    if not server_svc.send_command("backup\n", instance_name):
        return False, "Could not send the backup command to the server.", None
    deadline = time.monotonic() + WORLD_SNAPSHOT_TIMEOUT_SECONDS
    while True:
        # Hytale writes "<name>.zip.tmp" and moves it to "<name>.zip" when done,
        # so a new .zip name is a finished snapshot.
        new = sorted(_zip_names(folder) - before)
        if new:
            return True, f"Hytale world snapshot {new[-1]}", new[-1]
        if not server_svc.is_instance_running(instance_name) or _server_pid(instance_name) != pid:
            # Stopped, or restarted (exit code 8): this process's snapshot is gone.
            return False, "The server stopped before its world snapshot finished.", None
        if time.monotonic() >= deadline or _stop.is_set():
            return (
                False,
                "Hytale did not write a world snapshot in time. Check the server console "
                "for a backup error.",
                None,
            )
        _stop.wait(WORLD_SNAPSHOT_POLL_SECONDS)


# ---------------------------------------------------------------------------
# One scheduled backup
# ---------------------------------------------------------------------------

FAILURE_RETRY_SECONDS = 3600.0
TICK_SECONDS = 30.0
# Updates wait this long for a running scheduled backup of the instance.
UPDATE_WAIT_SECONDS = 30 * 60.0

# In memory only: what is running now and why a due backup is waiting.
_in_progress: dict[str, str] = {}
_deferred: dict[str, str] = {}
# The latest attempt per instance as recorded this session, merged over the
# state file (see _record_attempt).
_mem_attempts: dict[str, dict] = {}
_mem_lock = threading.Lock()


def _iso(ts: Optional[float]) -> Optional[str]:
    if ts is None:
        return None
    return datetime.fromtimestamp(ts, tz=UTC).isoformat()


def _apply_retention(instance_name: str, settings: dict, now: float) -> list[str]:
    """Delete scheduled full snapshots outside the retention rules. Returns names deleted."""
    scheduled = []
    for entry in bk.list_backups_for_instance(instance_name):
        if entry.backup_type != bk.BACKUP_TYPE_SCHEDULED:
            continue
        try:
            created = entry.created.timestamp()
        except (OverflowError, OSError, ValueError):
            continue  # no usable date: never a deletion candidate
        scheduled.append((entry.folder_name, created))
    deleted = []
    for folder in select_for_deletion(scheduled, settings["keep_last"], settings["keep_days"], now):
        try:
            bk.delete_scheduled_backup(instance_name, folder)
            deleted.append(folder)
        except Exception as exc:
            print(
                f"[backup-schedule] Retention kept {instance_name}/{folder}: {exc}",
                file=sys.stderr,
                flush=True,
            )
    return deleted


def run_backup(instance_name: str, now: Optional[float] = None) -> dict:
    """Run one scheduled backup of *instance_name* now, with every guard.

    Returns the result. status "deferred" (busy; nothing recorded as an
    attempt), "skipped" (recorded; e.g. running without a backup directory),
    "ok" or "failed".
    """
    started = time.time() if now is None else now
    try:
        op = server_svc.instance_operation(instance_name, "backup")
        op.__enter__()
    except server_svc.InstanceBusyError as exc:
        op_reason = {"backup": "backing_up", "restore": "restoring"}
        return _defer(instance_name, op_reason.get(exc.operation, exc.operation))
    try:
        busy = busy_reason_excluding_own_op(instance_name)
        if busy:
            return _defer(instance_name, busy)
        with _mem_lock:
            _deferred.pop(instance_name, None)
        instance_dir = resolve_instance_by_name(instance_name, "")
        if not instance_dir or not os.path.isdir(instance_dir):
            with _mem_lock:
                _run_now.discard(instance_name)
            return {"status": "skipped", "message": "The instance no longer exists."}
        settings = get_settings(instance_name)
        server_dir = resolve_instance_by_name(instance_name, SERVER_DIR)
        result: dict[str, Any] = {"started_at": started, "kind": None, "backup": None}
        if not server_dir or not os.path.isdir(server_dir):
            result.update(status="skipped", message="The server is not installed.")
        elif server_svc.is_instance_running(instance_name):
            folder = world_backup_dir(instance_name)
            if not folder:
                result.update(
                    status="skipped",
                    reason="running_no_world_backup_dir",
                    message=(
                        "The server was running and has no Hytale backup directory, so no "
                        "consistent backup could be taken. Add --backup-dir backups to its "
                        "startup arguments (takes effect at the next start), or stop it for "
                        "a full backup."
                    ),
                )
            else:
                result["kind"] = "world_snapshot"
                with _mem_lock:
                    _in_progress[instance_name] = "world_snapshot"
                ok, message, name = _take_world_snapshot(instance_name, folder)
                result.update(status="ok" if ok else "failed", message=message, backup=name)
        else:
            result["kind"] = "full"
            with _mem_lock:
                _in_progress[instance_name] = "full"
            try:
                entry = bk.create_backup_for_instance(
                    instance_name,
                    label="Scheduled backup",
                    exclude_server_cache=True,
                    backup_type=bk.BACKUP_TYPE_SCHEDULED,
                )
                result.update(status="ok", message="Full server backup", backup=entry.folder_name)
            except Exception as exc:
                result.update(status="failed", message=f"Backup failed: {exc}")
            if result["status"] == "ok":
                try:
                    result["deleted"] = _apply_retention(instance_name, settings, time.time())
                except Exception as exc:  # retention must never fail the backup
                    result["retention_error"] = str(exc)
        finished = time.time()
        result["finished_at"] = finished
        _record_attempt(instance_name, started, finished, result)
        _log(instance_name, result)
        return result
    finally:
        with _mem_lock:
            _in_progress.pop(instance_name, None)
        op.__exit__(None, None, None)


def _record_attempt(instance_name: str, started: float, finished: float, result: dict) -> None:
    """Persist the attempt. The in-memory copy is kept too, so a state file that
    can't be written (disk full) never makes the next tick run the backup again."""
    fields: dict[str, Any] = {"last_attempt_at": started, "last_result": result}
    if result["status"] == "ok":
        fields["last_success_at"] = finished
    with _mem_lock:
        _mem_attempts[instance_name] = dict(fields)
    try:
        _update_state(instance_name, **fields)
    except Exception as exc:
        print(
            f"[backup-schedule] Could not save the schedule state for {instance_name}: {exc}",
            file=sys.stderr,
            flush=True,
        )


def busy_reason_excluding_own_op(instance_name: str) -> Optional[str]:
    """busy_reason without the "backup" operation this run itself holds."""
    reason = busy_reason(instance_name)
    return None if reason == "backing_up" else reason


def _defer(instance_name: str, reason: str) -> dict:
    with _mem_lock:
        _deferred[instance_name] = reason
    return {"status": "deferred", "reason": reason}


def _log(instance_name: str, result: dict) -> None:
    deleted = result.get("deleted") or []
    extra = f"; retention deleted {len(deleted)}" if deleted else ""
    print(
        f"[backup-schedule] {instance_name}: {result['status']} - {result.get('message')}{extra}",
        file=sys.stderr,
        flush=True,
    )


# ---------------------------------------------------------------------------
# Status for the API
# ---------------------------------------------------------------------------


def get_status(instance_name: str, now: Optional[float] = None) -> dict:
    now = time.time() if now is None else now
    settings = get_settings(instance_name)
    state = get_state(instance_name)
    next_run = compute_next_run(settings, state, now)
    with _mem_lock:
        in_progress = _in_progress.get(instance_name)
        deferred = _deferred.get(instance_name)
    last_result = state.get("last_result")
    if isinstance(last_result, dict):
        last_result = dict(last_result)
        for key in ("started_at", "finished_at"):
            last_result[key] = _iso(_as_float(last_result.get(key)))
    else:
        last_result = None
    world_dir = world_backup_dir(instance_name)
    return {
        "instance": instance_name,
        "settings": settings,
        "enabled": settings["mode"] != "off",
        "next_run_at": _iso(next_run),
        "next_run_in_seconds": max(0, int(next_run - now)) if next_run is not None else None,
        "last_run_at": _iso(_as_float(state.get("last_attempt_at"))),
        "last_success_at": _iso(_as_float(state.get("last_success_at"))),
        "last_result": last_result,
        "in_progress": in_progress,
        "deferred_reason": deferred if settings["mode"] != "off" else None,
        # What a backup taken while the server runs would be.
        "running_backup_method": "world_snapshot" if world_dir else "unavailable",
        "world_backup_dir": world_dir,
    }


# ---------------------------------------------------------------------------
# Scheduler thread
# ---------------------------------------------------------------------------

_thread: Optional[threading.Thread] = None
_stop = threading.Event()
_wake = threading.Event()
_run_now: set[str] = set()
_cleaned_staging: set[str] = set()


def _scheduled_instances() -> list[str]:
    """Instances with a folder on disk, not hidden, whose schedule is on."""
    root = settings_svc.get_root_dir()
    if not root or not os.path.isdir(root):
        return []
    ignored = set(settings_svc.get_ignored_instances())
    stored = settings_svc.load().get(settings_svc.INSTANCE_BACKUP_SETTINGS_KEY)
    names = list(stored) if isinstance(stored, dict) else []
    return [
        name
        for name in names
        if name not in ignored
        and os.path.isdir(os.path.join(root, name))
        and get_settings(name)["mode"] != "off"
    ]


def _cleanup_staging_once() -> None:
    """Remove backup folders half-written by a manager that died, once per
    instance per session, for every instance (manual and pre-update backups
    are staged too)."""
    root = settings_svc.get_root_dir()
    if not root or not os.path.isdir(root):
        return
    for name in os.listdir(root):
        if name in _cleaned_staging or name.startswith("."):
            continue
        if not os.path.isdir(os.path.join(root, name)):
            continue
        _cleaned_staging.add(name)
        try:
            bk.cleanup_stale_staging(name)
        except Exception as exc:
            print(f"[backup-schedule] Staging cleanup of {name} failed: {exc}", file=sys.stderr)


def tick(now: Optional[float] = None) -> list[tuple[str, dict]]:
    """One scheduler pass: run every due (or run-now) backup. Returns what ran."""
    results = []
    _cleanup_staging_once()
    with _mem_lock:
        requested = set(_run_now)
    for name in sorted(set(_scheduled_instances()) | requested):
        if _stop.is_set():
            break
        try:
            outcome = _tick_instance(name, name in requested, now)
        except Exception as exc:  # one instance's failure must not stop the others
            print(f"[backup-schedule] {name}: scheduler error: {exc}", file=sys.stderr, flush=True)
            continue
        if outcome is not None:
            results.append((name, outcome))
    return results


def _tick_instance(name: str, requested: bool, now: Optional[float]) -> Optional[dict]:
    current = time.time() if now is None else now
    settings = get_settings(name)
    state = get_state(name)
    if not requested:
        if settings["mode"] == "off":
            return None
        if not state.get("enabled_at") and not state.get("last_attempt_at"):
            # Settings without state (state file lost): start counting now.
            _update_state(name, enabled_at=current)
            return None
        nxt = compute_next_run(settings, state, current)
        if nxt is None or current < nxt:
            with _mem_lock:
                _deferred.pop(name, None)
            return None
    result = run_backup(name, now=current)
    if result["status"] != "deferred":
        with _mem_lock:
            _run_now.discard(name)
    return result


def _loop() -> None:
    while not _stop.is_set():
        try:
            tick()
        except Exception as exc:
            print(f"[backup-schedule] Scheduler pass failed: {exc}", file=sys.stderr, flush=True)
        _wake.wait(TICK_SECONDS)
        _wake.clear()


def start_scheduler() -> None:
    """Start the scheduler thread (idempotent)."""
    global _thread
    if _thread is not None and _thread.is_alive():
        return
    _stop.clear()
    _thread = threading.Thread(target=_loop, name="backup-scheduler", daemon=True)
    _thread.start()


def stop_scheduler(timeout: float = 5.0) -> None:
    """Ask the scheduler to stop and wait briefly. A full backup copy in progress
    is not interrupted (the thread is a daemon; its staging folder is cleaned up
    on the next start)."""
    global _thread
    _stop.set()
    _wake.set()
    if _thread is not None:
        _thread.join(timeout)
    _thread = None


def is_scheduler_running() -> bool:
    return _thread is not None and _thread.is_alive()


def request_run_now(instance_name: str) -> None:
    """Queue a scheduled-style backup of the instance on the scheduler thread."""
    if not is_scheduler_running():
        raise RuntimeError("The backup scheduler is not running.")
    with _mem_lock:
        _run_now.add(instance_name)
    _wake.set()
