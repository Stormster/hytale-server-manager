"""
Version checking, downloading updates, and extracting them into the Server folder.
"""

import os
import shutil
import sys
import threading
import time
from collections.abc import Callable
from typing import Optional

from config import SERVER_DIR
from services import backup as bk
from services import downloader as dl
from services import nitrado_plugins as nitrado
from services.update_progress import make_dl_output_handler
from services.version_check import (
    get_all_instances_update_status,
    read_installed_patchline,
    read_installed_version,
    read_patchline_for_instance,
    read_version_for_instance,
    save_version_for_instance,
)

_update_in_progress: Optional[str] = None
_update_lock = threading.Lock()
BACKUP_FAILED_CODE = "backup_failed"


def get_update_in_progress() -> Optional[str]:
    """Instance name being updated, or None if no update in progress."""
    with _update_lock:
        return _update_in_progress


# (time.monotonic(), what it updated: an instance name, "__update_all__" or "")
_last_update_finished: Optional[tuple[float, str]] = None


def get_last_update_finished() -> Optional[tuple[float, str]]:
    """(time.monotonic(), instance) of the last update or setup that ended, or
    None. instance is as in get_update_in_progress: a name, "__update_all__"
    or "" (no active instance)."""
    with _update_lock:
        return _last_update_finished


# The instances an update of all ("__update_all__") is updating, once known.
_update_targets: Optional[frozenset[str]] = None


def get_update_targets() -> Optional[frozenset[str]]:
    """Instances the running update of all instances updates (and may stop),
    or None when no such update runs or it hasn't picked them yet."""
    with _update_lock:
        return _update_targets


def _set_update_targets(names: Optional[set[str]]) -> None:
    global _update_targets
    with _update_lock:
        _update_targets = frozenset(names) if names is not None else None


def _set_update_in_progress(instance_name: Optional[str]) -> None:
    with _update_lock:
        global _update_in_progress, _last_update_finished, _update_targets
        if instance_name is None and _update_in_progress is not None:
            _last_update_finished = (time.monotonic(), _update_in_progress)
        _update_in_progress = instance_name
        if instance_name is None:
            _update_targets = None


CACHE_ZIP = "server.zip"
CACHE_VERSION_FILE = "version.txt"

from utils.paths import ensure_dir, resolve_cache


def _clear_patchline_cache(patchline: str) -> None:
    """Remove cached files for this patchline. Called before downloading a new version."""
    cache_dir = resolve_cache(patchline)
    for name in (CACHE_ZIP, CACHE_VERSION_FILE):
        path = os.path.join(cache_dir, name)
        if os.path.isfile(path):
            try:
                os.remove(path)
            except OSError:
                pass


def _get_cached_zip(patchline: str) -> str | None:
    """Return path to cached zip if it exists and matches remote latest, else None."""
    cache_dir = resolve_cache(patchline)
    zip_path = os.path.join(cache_dir, CACHE_ZIP)
    version_path = os.path.join(cache_dir, CACHE_VERSION_FILE)
    if not os.path.isfile(zip_path) or not os.path.isfile(version_path):
        return None
    rc, remote = dl.print_version(patchline)
    if rc != 0 or not remote:
        return None
    remote = remote.strip()
    with open(version_path) as f:
        cached_ver = f.read().strip()
    return zip_path if cached_ver == remote else None


def _ensure_cached_server(
    patchline: str,
    on_status: Optional[Callable[[str], None]] = None,
    on_progress: Optional[Callable[[float, str], None]] = None,
) -> str:
    """Download to cache if needed. Returns path to cached zip. Raises on failure."""
    cached = _get_cached_zip(patchline)
    if cached:
        if on_status:
            on_status("Using cached download...")
        return cached

    cache_dir = resolve_cache(patchline)
    _clear_patchline_cache(patchline)
    ensure_dir(cache_dir)
    zip_path = os.path.join(cache_dir, CACHE_ZIP)

    if on_status:
        on_status(f"Downloading {patchline}...")

    done_event = threading.Event()
    dl_result: dict = {"rc": -1}
    output_handler = make_dl_output_handler(on_status, on_progress)

    def _dl_done(rc):
        dl_result["rc"] = rc
        done_event.set()

    dl.download_server(zip_path, patchline, on_output=output_handler, on_done=_dl_done)
    done_event.wait()

    if dl_result["rc"] != 0:
        raise RuntimeError("Download failed. Auth may have expired – try refreshing auth.")

    rc, new_ver = dl.print_version(patchline)
    if rc != 0 or not new_ver:
        new_ver = "unknown"

    version_path = os.path.join(cache_dir, CACHE_VERSION_FILE)
    with open(version_path, "w") as f:
        f.write(new_ver)

    return zip_path


def _replace_file(src: str, dst: str) -> None:
    """Copy src over dst atomically (copy to dst.new, then rename)."""
    tmp = dst + ".new"
    shutil.copy2(src, tmp)
    os.replace(tmp, dst)


def _extract_server_zip_to_instance(zip_path: str, instance_dir: str) -> None:
    """Extract server zip into the given instance directory."""
    if not instance_dir or not os.path.isabs(instance_dir):
        raise RuntimeError("No active instance selected – cannot install the update.")

    temp_dir = os.path.join(instance_dir, "temp_extract")
    if os.path.isdir(temp_dir):
        shutil.rmtree(temp_dir)
    os.makedirs(temp_dir)

    from utils.safe_zip import safe_extractall

    safe_extractall(zip_path, temp_dir)

    extracted_server = os.path.join(temp_dir, "Server")
    if not os.path.isdir(extracted_server):
        shutil.rmtree(temp_dir)
        raise RuntimeError("Unexpected zip structure – no Server folder found.")

    server_dir = os.path.join(instance_dir, SERVER_DIR)
    # Replace each live file via copy-to-temp + rename so a crash mid-update
    # never leaves a truncated jar or assets archive behind.
    for name in ("HytaleServer.jar", "HytaleServer.aot"):
        src = os.path.join(extracted_server, name)
        if os.path.isfile(src):
            _replace_file(src, os.path.join(server_dir, name))

    licenses_src = os.path.join(extracted_server, "Licenses")
    if os.path.isdir(licenses_src):
        licenses_dst = os.path.join(server_dir, "Licenses")
        licenses_new = licenses_dst + ".new"
        if os.path.isdir(licenses_new):
            shutil.rmtree(licenses_new)
        shutil.copytree(licenses_src, licenses_new)
        if os.path.isdir(licenses_dst):
            shutil.rmtree(licenses_dst)
        os.rename(licenses_new, licenses_dst)

    for name in ("Assets.zip", "start.bat", "start.sh"):
        src = os.path.join(temp_dir, name)
        dst = os.path.join(instance_dir, name)
        if os.path.isfile(src):
            _replace_file(src, dst)
            if name == "start.sh" and sys.platform != "win32":
                os.chmod(dst, 0o755)

    shutil.rmtree(temp_dir, ignore_errors=True)


def _looks_like_backup_path_failure(exc: Exception) -> bool:
    """Best-effort classifier for path-related backup copy failures."""
    text = str(exc).lower()
    return (
        "long-path" in text
        or "path not found" in text
        or "cannot find the path" in text
        or "winerror 206" in text
        or "file name too long" in text
    )


def _wait_for_scheduled_backup(
    instance_name: Optional[str], on_status: Optional[Callable[[str], None]] = None
) -> bool:
    """Wait for a scheduled backup (or restore) running on this instance to finish.

    Called after the update flag is set, so the scheduler starts no new backup
    meanwhile. False when it is still running after the wait.
    """
    from services import backup_schedule
    from services import server as server_svc

    if not server_svc.get_instance_operation(instance_name):
        return True
    if on_status:
        on_status(f"{instance_name}: waiting for a running backup to finish...")
    return server_svc.wait_for_instance_operation(
        instance_name, timeout=backup_schedule.UPDATE_WAIT_SECONDS
    )


def _pre_update_backup_wanted(instance_name: Optional[str], skip_backup: bool) -> bool:
    """skip_backup (the user's "continue without backup") always wins; otherwise
    the instance's backup_before_update setting (default on) decides."""
    if skip_backup:
        return False
    from services import backup_schedule

    return backup_schedule.backup_before_update_enabled(instance_name)


def perform_update(
    patchline: str = "release",
    on_status: Optional[Callable[[str], None]] = None,
    on_progress: Optional[Callable[[float, str], None]] = None,
    on_done: Optional[Callable[[bool, str, Optional[dict]], None]] = None,
    graceful: bool = False,
    skip_backup: bool = False,
) -> threading.Thread:
    def _worker():
        from services import server as server_svc
        from services.settings import get_active_instance, get_root_dir

        instance_name = get_active_instance()
        root = get_root_dir()
        if server_svc.is_stopping_elsewhere(instance_name):
            # An old manager backend is still saving this world: don't stop
            # anything and never touch its files.
            if on_done:
                on_done(False, server_svc.STOPPING_ELSEWHERE_MESSAGE, None)
            return
        try:
            _set_update_in_progress(instance_name or "")

            if not _wait_for_scheduled_backup(instance_name, on_status):
                if on_done:
                    on_done(
                        False,
                        "A backup of this server is still running, so the update was not "
                        "started. Try again when it finishes.",
                        None,
                    )
                return

            if server_svc.is_running():
                if on_status:
                    on_status("Stopping server for update...")
                if graceful:
                    if not _graceful_shutdown_with_warning(
                        instance_name, minutes=1, on_status=on_status
                    ):
                        _set_update_in_progress(None)
                        if on_done:
                            on_done(False, "Failed to stop server.", None)
                        return
                else:
                    server_svc.stop(instance_name=instance_name)
                    for _ in range(30):
                        if not server_svc.is_instance_running(instance_name):
                            break
                        time.sleep(1)
                    if server_svc.is_instance_running(instance_name):
                        _set_update_in_progress(None)
                        if on_done:
                            on_done(False, "Server did not stop in time.", None)
                        return

            zip_path = _ensure_cached_server(
                patchline, on_status=on_status, on_progress=on_progress
            )

            rc, new_ver = dl.print_version(patchline)
            if rc != 0 or not new_ver:
                new_ver = "unknown"

            instance_dir = os.path.join(root, instance_name) if root and instance_name else ""
            server_dir = os.path.join(instance_dir, SERVER_DIR)

            if os.path.isdir(server_dir):
                if skip_backup:
                    if on_status:
                        on_status(
                            "Skipping pre-update backup by request. "
                            "Please create a manual backup after this update."
                        )
                elif not _pre_update_backup_wanted(instance_name, skip_backup):
                    if on_status:
                        on_status("Pre-update backup is turned off for this server; skipping it.")
                else:
                    if on_status:
                        on_status("Creating backup before update...")
                    old_ver = read_installed_version()
                    old_pl = read_installed_patchline()
                    try:
                        bk.create_backup(
                            label=f"update from {old_ver} ({old_pl}) to {new_ver} ({patchline})",
                            exclude_server_cache=True,
                        )
                    except Exception as exc:
                        msg = (
                            "Pre-update backup failed, so the update was not started. "
                            "You can try again, or skip backup and continue (not recommended)."
                        )
                        if _looks_like_backup_path_failure(exc):
                            msg += (
                                " This looks like a Windows path-length issue. "
                                "Consider enabling long paths and using a shorter server root path."
                            )
                        if on_done:
                            on_done(
                                False,
                                msg,
                                {"code": BACKUP_FAILED_CODE, "can_skip_backup": True},
                            )
                        return

            if on_status:
                on_status("Extracting update...")
            _extract_server_zip_to_instance(zip_path, instance_dir)

            save_version_for_instance(instance_name, new_ver, patchline)

            if on_done:
                on_done(
                    True,
                    f"Update complete! Version: {new_ver}. You can start the server when ready.",
                    None,
                )
        except Exception as exc:
            if on_done:
                on_done(False, str(exc), None)
        finally:
            _set_update_in_progress(None)

    t = threading.Thread(target=_worker, daemon=True)
    t.start()
    return t


def perform_first_time_setup(
    patchline: str = "release",
    on_status: Optional[Callable[[str], None]] = None,
    on_progress: Optional[Callable[[float, str], None]] = None,
    on_done: Optional[Callable[[bool, str, Optional[dict]], None]] = None,
    graceful: bool = False,
    skip_backup: bool = False,
) -> threading.Thread:
    """Install server for the first time. Uses shared cache: if a build for this
    branch was already downloaded (by another instance or update), reuses it
    as long as it's still the latest. Checks remote version before deciding."""

    def _worker():
        import sys

        from services import server as server_svc
        from services.settings import get_active_instance

        instance_name = get_active_instance()
        try:
            if on_status:
                on_status("Setup starting...")
            print(
                f"[updater] First-time setup starting for instance: {instance_name}",
                file=sys.stderr,
                flush=True,
            )
            _set_update_in_progress(instance_name or "")

            if instance_name and server_svc.is_instance_running(instance_name):
                _set_update_in_progress(None)
                if on_done:
                    on_done(False, "Stop the server before installing.", None)
                return

            if not dl.has_downloader():
                print("[updater] Downloader not found, fetching...", file=sys.stderr, flush=True)
                if on_status:
                    on_status("Downloading Hytale downloader...")
                evt = threading.Event()
                fetch_result: dict = {"ok": False, "msg": ""}

                def _fetch_done(ok, msg):
                    fetch_result["ok"] = ok
                    fetch_result["msg"] = msg
                    evt.set()

                dl.fetch_downloader(on_status=on_status, on_done=_fetch_done)
                evt.wait()

                if not fetch_result["ok"]:
                    print(
                        f"[updater] Fetch downloader failed: {fetch_result['msg']}",
                        file=sys.stderr,
                        flush=True,
                    )
                    if on_done:
                        on_done(False, fetch_result["msg"], None)
                    return

            print(
                f"[updater] Ensuring cached server for {patchline}...", file=sys.stderr, flush=True
            )
            zip_path = _ensure_cached_server(
                patchline, on_status=on_status, on_progress=on_progress
            )

            rc, new_ver = dl.print_version(patchline)
            if rc != 0 or not new_ver:
                new_ver = "unknown"

            if on_status:
                on_status("Extracting server files...")
            from services.settings import get_root_dir

            instance_dir = os.path.join(get_root_dir(), instance_name)
            os.makedirs(os.path.join(instance_dir, SERVER_DIR), exist_ok=True)
            _extract_server_zip_to_instance(zip_path, instance_dir)

            # Install Nitrado plugins on first-time setup (new server has no mods yet)
            nitrado.install_nitrado_plugins(
                os.path.join(instance_dir, SERVER_DIR), on_status=on_status
            )

            save_version_for_instance(instance_name, new_ver, patchline)

            if on_done:
                on_done(True, f"Setup complete! Version: {new_ver}", None)
        except Exception as exc:
            print(f"[updater] Setup failed: {exc}", file=sys.stderr, flush=True)
            if on_done:
                on_done(False, str(exc), None)
        finally:
            _set_update_in_progress(None)

    t = threading.Thread(target=_worker, daemon=True)
    t.start()
    return t


def _graceful_shutdown_with_warning(
    instance_name: Optional[str],
    minutes: int = 1,
    on_status: Optional[Callable[[str], None]] = None,
) -> bool:
    """Announce shutdown via /say, wait, then stop. Returns True if server stopped.
    minutes=1: 1 min, 30s, 10s warnings. minutes=10: 10, 5, 2, 1 min, 30s, 10s."""
    from services import server as server_svc

    inst = instance_name or server_svc.get_running_instance()
    if not inst or not server_svc.is_instance_running(inst):
        return True

    msg = "Server will shut down in {remaining} to update. Please update your client to rejoin."

    def _say(remaining: str) -> None:
        server_svc.send_command(
            f"/say {msg.format(remaining=remaining)}\n",
            instance_name=inst,
        )
        if on_status:
            on_status(f"Warned players: {remaining} until shutdown")

    if minutes <= 1:
        if on_status:
            on_status("Sending shutdown warnings to players...")
        _say("1 minute")
        deadline = time.time() + 60
        # Wait 30 sec, send "30 seconds"
        for _ in range(30):
            if not server_svc.is_instance_running(inst):
                return True
            time.sleep(1)
        if server_svc.is_instance_running(inst):
            _say("30 seconds")
        # Wait 20 more sec (50 total), send "10 seconds"
        for _ in range(20):
            if not server_svc.is_instance_running(inst):
                return True
            time.sleep(1)
        if server_svc.is_instance_running(inst):
            _say("10 seconds")
        if on_status:
            on_status("Shutting down server...")
        # Wait remaining 10 sec to deadline
        while time.time() < deadline:
            if not server_svc.is_instance_running(inst):
                return True
            time.sleep(1)
    else:
        schedule = [
            (600, "10 minutes"),
            (300, "5 minutes"),
            (120, "2 minutes"),
            (60, "1 minute"),
            (30, "30 seconds"),
            (10, "10 seconds"),
        ]
        _say("10 minutes")
        next_idx = 1
        deadline = time.time() + 600
        while next_idx < len(schedule) and time.time() < deadline:
            if not server_svc.is_instance_running(inst):
                return True
            remaining_sec = int(deadline - time.time())
            target_sec, label = schedule[next_idx]
            if remaining_sec <= target_sec:
                _say(label)
                next_idx += 1
            time.sleep(1)
        while time.time() < deadline:
            if not server_svc.is_instance_running(inst):
                return True
            time.sleep(1)

    if server_svc.is_instance_running(inst):
        server_svc.stop(instance_name=inst)
        for _ in range(30):
            if not server_svc.is_instance_running(inst):
                return True
            time.sleep(1)
        return False
    return True


def perform_update_all(
    on_status: Optional[Callable[[str], None]] = None,
    on_progress: Optional[Callable[[float, str], None]] = None,
    on_done: Optional[Callable[[bool, str, Optional[dict]], None]] = None,
    instance_filter: Optional[list[str]] = None,
    graceful: bool = False,
    graceful_minutes: int = 1,
    skip_backup: bool = False,
) -> threading.Thread:
    """Update installed instances that have updates available. Uses cache – downloads each version once.
    If instance_filter is provided, only update those instances. Otherwise update all with updates."""

    def _worker():
        from services import server as server_svc
        from services.settings import get_root_dir

        try:
            _set_update_in_progress("__update_all__")
            root = get_root_dir()
            if not root:
                if on_done:
                    on_done(False, "No servers folder configured.", None)
                return

            status = get_all_instances_update_status()
            instances_data = status.get("instances", {})
            to_update = [
                (name, info)
                for name, info in instances_data.items()
                if info.get("update_available")
                and (instance_filter is None or name in instance_filter)
            ]
            if not to_update:
                if on_done:
                    on_done(True, "All instances are already up to date.", None)
                return
            # Crash auto-restart: only these instances' exits are the update's.
            _set_update_targets({name for name, _ in to_update})

            # Group by patchline to minimize downloads
            by_patchline: dict[str, list[tuple[str, dict]]] = {}
            for name, info in to_update:
                pl = info.get("installed_patchline") or "release"
                by_patchline.setdefault(pl, []).append((name, info))

            success_count = 0
            updated_names: list[str] = []
            skipped_names: list[str] = []
            errors: list[str] = []

            for patchline, items in by_patchline.items():
                try:
                    zip_path = _ensure_cached_server(
                        patchline, on_status=on_status, on_progress=on_progress
                    )
                except Exception as exc:
                    errors.append(f"Download failed ({patchline}): {exc}")
                    continue

                rc, new_ver = dl.print_version(patchline)
                if rc != 0 or not new_ver:
                    new_ver = "unknown"

                for instance_name, _info in items:
                    if server_svc.is_stopping_elsewhere(instance_name):
                        # Skip it, never touch its files; the rest of the run goes on.
                        skipped_names.append(instance_name)
                        errors.append(f"{instance_name}: {server_svc.STOPPING_ELSEWHERE_MESSAGE}")
                        if on_status:
                            on_status(
                                f"{instance_name}: skipped (still stopping from a previous session)"
                            )
                        continue
                    if not _wait_for_scheduled_backup(instance_name, on_status):
                        skipped_names.append(instance_name)
                        errors.append(f"{instance_name}: a backup is still running; not updated")
                        continue
                    if server_svc.is_instance_running(instance_name):
                        if on_status:
                            on_status(f"{instance_name}: stopping for update...")
                        if graceful:
                            if not _graceful_shutdown_with_warning(
                                instance_name, minutes=graceful_minutes, on_status=on_status
                            ):
                                errors.append(f"{instance_name}: failed to stop server")
                                continue
                        else:
                            server_svc.stop(instance_name=instance_name)
                            for _ in range(30):
                                if not server_svc.is_instance_running(instance_name):
                                    break
                                time.sleep(1)
                            if server_svc.is_instance_running(instance_name):
                                errors.append(f"{instance_name}: did not stop in time")
                                continue

                    instance_dir = os.path.join(root, instance_name)
                    server_dir = os.path.join(instance_dir, SERVER_DIR)

                    try:
                        if on_status:
                            on_status(f"Updating {instance_name}...")
                        if os.path.isdir(server_dir):
                            if skip_backup:
                                if on_status:
                                    on_status(
                                        f"{instance_name}: skipping pre-update backup by request. "
                                        "Create a manual backup after update."
                                    )
                            elif not _pre_update_backup_wanted(instance_name, skip_backup):
                                if on_status:
                                    on_status(
                                        f"{instance_name}: pre-update backup is turned off "
                                        "for this server; skipping it."
                                    )
                            else:
                                old_ver = read_version_for_instance(instance_name)
                                old_pl = read_patchline_for_instance(instance_name)
                                bk.create_backup_for_instance(
                                    instance_name,
                                    label=f"update from {old_ver} ({old_pl}) to {new_ver} ({patchline})",
                                    exclude_server_cache=True,
                                )
                        _extract_server_zip_to_instance(zip_path, instance_dir)
                        save_version_for_instance(instance_name, new_ver, patchline)
                        success_count += 1
                        updated_names.append(instance_name)
                    except Exception as exc:
                        errors.append(f"{instance_name}: {exc}")

            msg = f"Updated {success_count} instance(s). You can start the server(s) when ready."
            if errors:
                msg += " " + "; ".join(errors)
            if on_done:
                on_done(
                    success_count > 0,
                    msg,
                    {"updated": updated_names, "skipped": skipped_names, "errors": errors},
                )
        except Exception as exc:
            if on_done:
                on_done(False, str(exc), None)
        finally:
            _set_update_in_progress(None)

    t = threading.Thread(target=_worker, daemon=True)
    t.start()
    return t
