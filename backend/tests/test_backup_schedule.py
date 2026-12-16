"""Scheduled backups: retention never touches anything but scheduled backups, the
schedule math holds across DST and sleep, busy instances are deferred, the
pre-update backup toggle covers both update paths (including the addon's
perform_update_all), and a running server gets Hytale's own world snapshot
instead of a copy of live files."""

import json
import os
import sys
import textwrap
import threading
import time
from datetime import UTC, datetime, timedelta, tzinfo

import pytest

import services.backup as bk
import services.backup_schedule as sched
import services.nitrado_plugins as nitrado
import services.ports as ports
import services.server as server_svc
import services.settings as settings
import services.updater as updater
import utils.java as java_util

# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def root(monkeypatch, tmp_path):
    settings_dir = tmp_path / "appdata"
    settings_dir.mkdir()
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)
    state_file = tmp_path / "data" / "backup_schedule_state.json"
    monkeypatch.setattr(sched, "_state_path", lambda: str(state_file))
    for name in ("_in_progress", "_deferred"):
        monkeypatch.setattr(sched, name, {})
    monkeypatch.setattr(sched, "_run_now", set())
    monkeypatch.setattr(sched, "_cleaned_staging", set())
    monkeypatch.setattr(sched, "_mem_attempts", {})
    monkeypatch.setattr(updater, "_last_update_finished", None)
    monkeypatch.setattr(server_svc, "get_servers_stopping_elsewhere", lambda: {})
    servers = tmp_path / "servers"
    servers.mkdir()
    settings.set_root_dir(str(servers))
    yield servers
    updater._set_update_in_progress(None)


def make_instance(root, name="Alpha"):
    server = root / name / "Server"
    (server / "universe" / "worlds" / "default").mkdir(parents=True)
    (server / "HytaleServer.jar").write_bytes(b"jar")
    (server / "universe" / "worlds" / "default" / "chunk.bin").write_bytes(b"world")
    (root / name / "Assets.zip").write_bytes(b"assets")
    return name


def make_backup(root, instance, folder, backup_type, created: datetime, meta=True):
    path = root / instance / "backups" / folder
    (path / "Server").mkdir(parents=True)
    if meta is True:
        data = {"type": backup_type, "label": folder, "created": created.isoformat()}
        (path / "backup_info.json").write_text(json.dumps(data), encoding="utf-8")
    elif meta == "corrupt":
        (path / "backup_info.json").write_text("{not json", encoding="utf-8")
    return path


def backups_of(root, instance):
    folder = root / instance / "backups"
    return sorted(p.name for p in folder.iterdir()) if folder.is_dir() else []


# ---------------------------------------------------------------------------
# Retention selection (pure)
# ---------------------------------------------------------------------------

DAY = 86400.0
NOW = 1_800_000_000.0


def ages(*days):
    return [(f"b{i}", NOW - d * DAY) for i, d in enumerate(days)]


@pytest.mark.parametrize(
    "items, keep_last, keep_days, expected",
    [
        # Inside the last N: kept whatever the age.
        (ages(30, 40, 50), 3, 7, []),
        # Outside the last N but young enough: kept.
        (ages(1, 2, 3, 4), 2, 7, []),
        # Outside the last N AND older than N days: deleted.
        (ages(1, 2, 10, 20), 2, 7, ["b2", "b3"]),
        # Exactly keep_days old is not "older than": kept.
        (ages(1, 2, 7), 1, 7, ["b1"][:0]),
        # keep_days 0: only the count applies.
        (ages(0.1, 0.2, 0.3), 1, 0, ["b1", "b2"]),
        # keep_last below 1 is treated as 1: the newest always survives.
        (ages(100, 200), 0, 1, ["b1"]),
        # Order of the input does not matter (sorted by creation time).
        (
            [("old", NOW - 30 * DAY), ("new", NOW - 1 * DAY), ("mid", NOW - 20 * DAY)],
            1,
            7,
            ["mid", "old"],
        ),
        # A backup dated in the future (clock skew) is young: kept.
        ([("future", NOW + DAY), ("a", NOW - 1), ("old", NOW - 30 * DAY)], 1, 7, ["old"]),
        # Nothing to delete from an empty list.
        ([], 1, 0, []),
    ],
)
def test_select_for_deletion(items, keep_last, keep_days, expected):
    assert sorted(sched.select_for_deletion(items, keep_last, keep_days, NOW)) == sorted(expected)


def test_retention_on_disk_deletes_only_old_scheduled_backups(root):
    name = make_instance(root)
    now = datetime.now()
    old = now - timedelta(days=30)
    for i in range(4):
        make_backup(root, name, f"sched_old_{i}", "scheduled", old - timedelta(hours=i))
    make_backup(root, name, "sched_new", "scheduled", now - timedelta(hours=1))
    make_backup(root, name, "manual_old", "manual", old - timedelta(days=5))
    make_backup(root, name, "preupdate_old", "pre-update", old - timedelta(days=5))
    make_backup(root, name, "no_meta", None, old, meta=False)
    make_backup(root, name, "corrupt_meta", None, old, meta="corrupt")
    # A scheduled backup the user renamed is theirs now.
    renamed = make_backup(root, name, "sched_renamed", "scheduled", old - timedelta(days=9))
    bk.rename_backup(bk.BackupEntry(str(renamed)), "Before the castle build")

    deleted = sched._apply_retention(name, {"keep_last": 2, "keep_days": 7}, time.time())

    assert sorted(deleted) == ["sched_old_1", "sched_old_2", "sched_old_3"]
    assert backups_of(root, name) == [
        "corrupt_meta",
        "manual_old",
        "no_meta",
        "preupdate_old",
        "sched_new",
        "sched_old_0",
        "sched_renamed",
    ]
    meta = json.loads((renamed / "backup_info.json").read_text(encoding="utf-8"))
    assert meta["type"] == "manual" and meta["was_scheduled"] is True


@pytest.mark.parametrize("folder", ["", ".", "..", "../Beta", "a/b", "a\\b", ".incomplete-1-x"])
def test_delete_scheduled_backup_refuses_bad_names(root, folder):
    name = make_instance(root)
    with pytest.raises(ValueError):
        bk.delete_scheduled_backup(name, folder)


def test_delete_scheduled_backup_refuses_non_scheduled(root):
    name = make_instance(root)
    make_backup(root, name, "mine", "manual", datetime.now() - timedelta(days=99))
    with pytest.raises(ValueError, match="not a scheduled backup"):
        bk.delete_scheduled_backup(name, "mine")
    assert backups_of(root, name) == ["mine"]


# ---------------------------------------------------------------------------
# Schedule math
# ---------------------------------------------------------------------------

_EST = timedelta(hours=-5)
_EDT = timedelta(hours=-4)


class Eastern2026(tzinfo):
    """US Eastern for 2026 with PEP 495 fold semantics, so DST tests behave the
    same on every machine (Windows has no tz database without tzdata).
    DST starts 2026-03-08 02:00 EST (07:00 UTC), ends 2026-11-01 02:00 EDT (06:00 UTC)."""

    START_UTC = datetime(2026, 3, 8, 7, 0)
    END_UTC = datetime(2026, 11, 1, 6, 0)

    def utcoffset(self, dt):
        naive = dt.replace(tzinfo=None)
        if datetime(2026, 3, 8, 2) <= naive < datetime(2026, 3, 8, 3):  # gap
            return _EST if dt.fold == 0 else _EDT
        if datetime(2026, 11, 1, 1) <= naive < datetime(2026, 11, 1, 2):  # overlap
            return _EDT if dt.fold == 0 else _EST
        if datetime(2026, 3, 8, 3) <= naive < datetime(2026, 11, 1, 1):
            return _EDT
        return _EST

    def dst(self, dt):
        return self.utcoffset(dt) - _EST

    def tzname(self, dt):
        return "EDT" if self.utcoffset(dt) == _EDT else "EST"

    def fromutc(self, dt):
        utc = dt.replace(tzinfo=None)
        if self.START_UTC <= utc < self.END_UTC:
            return (utc + _EDT).replace(tzinfo=self, fold=0)
        fold = 1 if self.END_UTC <= utc < self.END_UTC + timedelta(hours=1) else 0
        return (utc + _EST).replace(tzinfo=self, fold=fold)


TZ = Eastern2026()


def utc_ts(*args):
    return datetime(*args, tzinfo=UTC).timestamp()


def test_daily_run_plain_day():
    ref = utc_ts(2026, 6, 1, 12, 0)  # 08:00 EDT
    assert sched.next_daily_run(ref, "14:30", TZ) == utc_ts(2026, 6, 1, 18, 30)
    assert sched.next_daily_run(ref, "03:00", TZ) == utc_ts(2026, 6, 2, 7, 0)


def test_daily_run_is_strictly_after_reference():
    at_run = utc_ts(2026, 6, 1, 18, 30)  # exactly 14:30 EDT
    assert sched.next_daily_run(at_run, "14:30", TZ) == utc_ts(2026, 6, 2, 18, 30)


def test_daily_run_across_spring_forward():
    # 03:00 local both days: only 23 hours apart in real time.
    first = sched.next_daily_run(utc_ts(2026, 3, 7, 0, 0), "03:00", TZ)
    assert first == utc_ts(2026, 3, 7, 8, 0)  # 03:00 EST
    second = sched.next_daily_run(first, "03:00", TZ)
    assert second == utc_ts(2026, 3, 8, 7, 0)  # 03:00 EDT
    assert second - first == 23 * 3600


def test_daily_run_in_spring_forward_gap_runs_once_shifted():
    # 02:30 does not exist on 2026-03-08: it runs at 03:30 EDT, once.
    ref = utc_ts(2026, 3, 7, 12, 0)
    run = sched.next_daily_run(ref, "02:30", TZ)
    assert run == utc_ts(2026, 3, 8, 7, 30)
    assert datetime.fromtimestamp(run, TZ).strftime("%H:%M") == "03:30"
    nxt = sched.next_daily_run(run, "02:30", TZ)
    assert nxt == utc_ts(2026, 3, 9, 6, 30)  # 02:30 EDT the next day


def test_daily_run_in_fall_back_overlap_runs_once():
    # 01:30 happens twice on 2026-11-01; the schedule fires on the first only.
    ref = utc_ts(2026, 10, 31, 16, 0)
    run = sched.next_daily_run(ref, "01:30", TZ)
    assert run == utc_ts(2026, 11, 1, 5, 30)  # 01:30 EDT
    assert sched.next_daily_run(run, "01:30", TZ) == utc_ts(2026, 11, 2, 6, 30)
    # Woken during the second 01:30 (EST): still not again that day.
    second_occurrence = utc_ts(2026, 11, 1, 6, 30)
    assert sched.next_daily_run(second_occurrence, "01:30", TZ) == utc_ts(2026, 11, 2, 6, 30)


def test_daily_run_system_local_time_smoke():
    ref = time.time()
    run = sched.next_daily_run(ref, "12:00")
    assert ref < run <= ref + 25 * 3600
    assert datetime.fromtimestamp(run).strftime("%H:%M") == "12:00"


INTERVAL = {"mode": "interval", "interval_hours": 2, "daily_time": "03:00"}
DAILY = {"mode": "daily", "interval_hours": 24, "daily_time": "14:30"}


def test_interval_counts_elapsed_time_across_dst():
    last = utc_ts(2026, 3, 8, 6, 0)  # 01:00 EST, an hour before the change
    state = {"last_attempt_at": last, "last_result": {"status": "ok"}}
    nxt = sched.compute_next_run({**INTERVAL, "interval_hours": 24}, state, last + 60)
    assert nxt == last + 24 * 3600  # 24 real hours, though the wall clock moves 25


def test_off_has_no_next_run():
    assert sched.compute_next_run({"mode": "off"}, {"last_attempt_at": 1.0}, NOW) is None


def test_after_sleep_due_once_and_counted_from_now():
    last = NOW - 10 * 3600  # asleep for five intervals
    state = {"last_attempt_at": last, "last_result": {"status": "ok"}}
    assert sched.compute_next_run(INTERVAL, state, NOW) == last + 2 * 3600 < NOW
    # The run at NOW is the only one: the next is counted from it.
    state = {"last_attempt_at": NOW, "last_result": {"status": "ok"}}
    assert sched.compute_next_run(INTERVAL, state, NOW + 1) == NOW + 2 * 3600


def test_enabled_at_counts_from_turning_on():
    state = {"last_attempt_at": NOW - 90 * DAY, "enabled_at": NOW - 60}
    assert sched.compute_next_run(INTERVAL, state, NOW) == NOW - 60 + 2 * 3600


def test_clock_moved_back_counts_from_now():
    state = {"last_attempt_at": NOW + 5 * DAY, "last_result": {"status": "ok"}}
    assert sched.compute_next_run(INTERVAL, state, NOW) == NOW + 2 * 3600


def test_failure_retries_within_an_hour_not_every_tick():
    state = {"last_attempt_at": NOW, "last_result": {"status": "failed"}}
    daily_next = sched.compute_next_run(DAILY, state, NOW + 60)
    assert daily_next == NOW + sched.FAILURE_RETRY_SECONDS
    interval_next = sched.compute_next_run(INTERVAL, state, NOW + 60)
    assert interval_next == NOW + sched.FAILURE_RETRY_SECONDS  # min(2 h, 1 h)


# ---------------------------------------------------------------------------
# Settings validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "update",
    [
        {"mode": "hourly"},
        {"interval_hours": 0},
        {"interval_hours": 169},
        {"interval_hours": 1.5},
        {"interval_hours": True},
        {"daily_time": "24:00"},
        {"daily_time": "3:00"},
        {"daily_time": "03:60"},
        {"keep_last": 0},
        {"keep_last": 1001},
        {"keep_days": -1},
        {"backup_before_update": "yes"},
        {"surprise": 1},
    ],
)
def test_validate_settings_rejects(update):
    with pytest.raises(ValueError):
        sched.validate_settings(update)


def test_defaults_are_off_with_backup_before_update_on(root):
    name = make_instance(root)
    s = sched.get_settings(name)
    assert s["mode"] == "off" and s["backup_before_update"] is True
    assert sched.get_status(name)["next_run_at"] is None


def test_corrupt_stored_value_falls_back_to_default(root):
    name = make_instance(root)
    settings.set_instance_backup_settings_raw(name, {"mode": "always", "keep_last": -5})
    s = sched.get_settings(name)
    assert s["mode"] == "off" and s["keep_last"] == sched.DEFAULT_SETTINGS["keep_last"]


def test_settings_and_state_follow_rename_and_delete(root):
    from services import instances as inst_svc

    name = make_instance(root)
    sched.set_settings(name, {"mode": "daily", "daily_time": "04:15"})
    assert sched.get_state(name)["enabled_at"]
    inst_svc.rename_instance(name, "Renamed")
    assert sched.get_settings("Renamed")["daily_time"] == "04:15"
    assert sched.get_state("Renamed")["enabled_at"]
    assert sched.get_state(name) == {}
    inst_svc.delete_instance("Renamed")
    assert sched.get_settings("Renamed")["mode"] == "off"
    assert sched.get_state("Renamed") == {}


# ---------------------------------------------------------------------------
# Scheduler: due runs, stampede protection, busy instances
# ---------------------------------------------------------------------------


def scheduled_folders(root, name):
    return [
        e.folder_name
        for e in bk.list_backups_for_instance(name)
        if e.backup_type == bk.BACKUP_TYPE_SCHEDULED
    ]


def test_tick_runs_full_backup_once_after_sleep(root):
    name = make_instance(root)
    sched.set_settings(name, {"mode": "interval", "interval_hours": 2})
    t0 = time.time()
    sched._update_state(name, enabled_at=t0 - 10 * 3600)  # five runs "missed"

    results = sched.tick(now=t0)
    assert [(n, r["status"], r["kind"]) for n, r in results] == [(name, "ok", "full")]
    assert len(scheduled_folders(root, name)) == 1
    entry = bk.list_backups_for_instance(name)[0]
    assert (root / name / "backups" / entry.folder_name / "Server" / "universe").is_dir()

    assert sched.tick(now=t0 + 60) == []  # not due again
    assert len(scheduled_folders(root, name)) == 1
    status = sched.get_status(name, now=t0 + 60)
    assert status["last_result"]["status"] == "ok"
    assert status["next_run_in_seconds"] == 2 * 3600 - 60


def test_tick_off_or_not_due_does_nothing(root):
    name = make_instance(root)
    assert sched.tick() == []
    sched.set_settings(name, {"mode": "daily", "daily_time": "03:00"})
    assert sched.tick() == []
    assert backups_of(root, name) == []


@pytest.mark.parametrize(
    "busy",
    ["updating", "updating_all", "stopping_elsewhere", "stopping", "starting", "restoring"],
)
def test_tick_defers_busy_instance(root, monkeypatch, busy):
    name = make_instance(root)
    sched.set_settings(name, {"mode": "interval", "interval_hours": 1})
    t0 = time.time()
    sched._update_state(name, enabled_at=t0 - 2 * 3600)

    with monkeypatch.context() as m:
        restore_op = None
        if busy == "updating":
            updater._set_update_in_progress("")  # perform_update with no active instance
        elif busy == "updating_all":
            updater._set_update_in_progress("__update_all__")
        elif busy == "stopping_elsewhere":
            m.setattr(server_svc, "get_servers_stopping_elsewhere", lambda: {name: 1234})
        elif busy == "stopping":
            m.setattr(server_svc, "get_stop_progress", lambda n: (3.0, 90.0))
        elif busy == "starting":
            m.setattr(server_svc, "_starting", {name})
        elif busy == "restoring":
            restore_op = server_svc.instance_operation(name, "restore")
            restore_op.__enter__()
        try:
            results = sched.tick(now=t0)
            assert results[0][1]["status"] == "deferred"
            assert backups_of(root, name) == []
            assert "last_attempt_at" not in sched.get_state(name)  # not an attempt
            assert sched.get_status(name)["deferred_reason"]
        finally:
            updater._set_update_in_progress(None)
            updater._last_update_finished = None  # grace after updates: tested separately
            if restore_op is not None:
                restore_op.__exit__(None, None, None)

    # Busy no more: the next tick takes the backup.
    results = sched.tick(now=t0 + 30)
    assert results[0][1]["status"] == "ok"
    assert sched.get_status(name)["deferred_reason"] is None


def test_failed_backup_leaves_nothing_and_keeps_old_backups(root, monkeypatch):
    name = make_instance(root)
    sched.set_settings(
        name, {"mode": "interval", "interval_hours": 1, "keep_last": 1, "keep_days": 0}
    )
    make_backup(root, name, "sched_old", "scheduled", datetime.now() - timedelta(days=60))
    t0 = time.time()
    sched._update_state(name, enabled_at=t0 - 2 * 3600)

    def broken_copy(src, dst, **kw):
        os.makedirs(os.path.join(dst, "universe"))
        with open(os.path.join(dst, "universe", "half.bin"), "wb") as f:
            f.write(b"half")
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(bk, "_copy_server_for_backup", broken_copy)
    result = sched.tick(now=t0)[0][1]
    assert result["status"] == "failed"
    # No half-written folder anywhere, and retention did not run.
    assert backups_of(root, name) == ["sched_old"]
    assert (
        sched.compute_next_run(sched.get_settings(name), sched.get_state(name), t0 + 1)
        == t0 + sched.FAILURE_RETRY_SECONDS
    )


def test_stale_staging_from_dead_process_is_cleaned(root, monkeypatch):
    name = make_instance(root)
    backups = root / name / "backups"
    (backups / ".incomplete-999999-backup_x" / "Server").mkdir(parents=True)
    (backups / f".incomplete-{os.getpid()}-backup_y").mkdir()
    monkeypatch.setattr(server_svc, "_pid_alive", lambda pid: False)
    assert bk.cleanup_stale_staging(name) == [".incomplete-999999-backup_x"]
    assert backups_of(root, name) == [f".incomplete-{os.getpid()}-backup_y"]
    assert bk.list_backups_for_instance(name) == []


def test_start_and_restore_refused_during_scheduled_backup(root):
    name = make_instance(root)
    settings.set_active_instance(name)
    entry = bk.create_backup_for_instance(name, label="mine")
    done = []
    with server_svc.instance_operation(name, "backup"):
        assert server_svc.start(name, on_done=done.append) is None
        assert done == [-1]
        with pytest.raises(server_svc.InstanceBusyError):
            bk.restore_backup(entry)
        with pytest.raises(ValueError):
            from services import instances as inst_svc

            inst_svc.delete_instance(name)
    assert (root / name).is_dir()


def test_concurrent_backups_in_same_minute_get_separate_folders(root):
    name = make_instance(root)
    errors = []
    results = []

    def one(i):
        try:
            results.append(bk.create_backup_for_instance(name, label=f"b{i}").folder_name)
        except Exception as exc:  # pragma: no cover - reported below
            errors.append(exc)

    threads = [threading.Thread(target=one, args=(i,)) for i in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert len(set(results)) == 4
    labels = sorted(e.label for e in bk.list_backups_for_instance(name))
    assert labels == ["b0", "b1", "b2", "b3"]


# ---------------------------------------------------------------------------
# Pre-update backup toggle, through both update paths
# ---------------------------------------------------------------------------


@pytest.fixture
def fake_update(root, monkeypatch, tmp_path):
    name = make_instance(root)
    extracted: list[str] = []
    monkeypatch.setattr(
        updater,
        "get_all_instances_update_status",
        lambda: {"instances": {name: {"update_available": True, "installed_patchline": "release"}}},
    )
    monkeypatch.setattr(updater, "_ensure_cached_server", lambda *a, **k: str(tmp_path / "s.zip"))
    monkeypatch.setattr(updater.dl, "print_version", lambda pl: (0, "2026.02.01-new"))
    monkeypatch.setattr(
        updater,
        "_extract_server_zip_to_instance",
        lambda z, d: extracted.append(os.path.basename(d)),
    )
    monkeypatch.setattr(updater, "save_version_for_instance", lambda *a: None)
    monkeypatch.setattr(updater, "read_version_for_instance", lambda n: "2026.01.01-old")
    monkeypatch.setattr(updater, "read_patchline_for_instance", lambda n: "release")
    monkeypatch.setattr(updater, "read_installed_version", lambda: "2026.01.01-old")
    monkeypatch.setattr(updater, "read_installed_patchline", lambda: "release")
    settings.set_active_instance(name)
    return name, extracted


def run_update_all(**kw):
    out: dict = {}
    statuses: list[str] = []

    def on_done(ok, msg, details=None):
        out.update(ok=ok, msg=msg, details=details)

    th = updater.perform_update_all(on_status=statuses.append, on_done=on_done, **kw)
    th.join(30)
    assert not th.is_alive()
    return out, statuses


def run_update(**kw):
    out: dict = {}
    statuses: list[str] = []

    def on_done(ok, msg, details=None):
        out.update(ok=ok, msg=msg, details=details)

    th = updater.perform_update("release", on_status=statuses.append, on_done=on_done, **kw)
    th.join(30)
    assert not th.is_alive()
    return out, statuses


def pre_update_backups(name):
    return [e for e in bk.list_backups_for_instance(name) if e.backup_type == "pre-update"]


def test_addon_update_all_path_backs_up_by_default(fake_update):
    name, extracted = fake_update
    # Exactly how the addon's auto-update scheduler calls it.
    out, _ = run_update_all(instance_filter=[name], graceful=True, graceful_minutes=10)
    assert out["ok"] and extracted == [name]
    assert len(pre_update_backups(name)) == 1


def test_update_all_respects_toggle_off(fake_update):
    name, extracted = fake_update
    sched.set_settings(name, {"backup_before_update": False})
    out, statuses = run_update_all(instance_filter=[name], graceful=True, graceful_minutes=10)
    assert out["ok"] and extracted == [name]
    assert pre_update_backups(name) == []
    assert any("turned off" in s for s in statuses)


def test_single_update_respects_toggle_and_skip(fake_update):
    name, extracted = fake_update
    out, _ = run_update()
    assert out["ok"] and len(pre_update_backups(name)) == 1
    sched.set_settings(name, {"backup_before_update": False})
    out, statuses = run_update()
    assert out["ok"] and len(pre_update_backups(name)) == 1
    assert any("turned off" in s for s in statuses)
    # skip_backup (the user's explicit choice) still wins with the toggle on.
    sched.set_settings(name, {"backup_before_update": True})
    out, _ = run_update(skip_backup=True)
    assert out["ok"] and len(pre_update_backups(name)) == 1
    assert extracted == [name, name, name]


def test_update_waits_for_running_scheduled_backup(fake_update, monkeypatch):
    name, extracted = fake_update
    op = server_svc.instance_operation(name, "backup")
    op.__enter__()
    release = threading.Timer(0.5, lambda: op.__exit__(None, None, None))
    release.start()
    started = time.monotonic()
    out, statuses = run_update_all(instance_filter=[name], graceful=True)
    assert out["ok"] and extracted == [name]
    assert time.monotonic() - started >= 0.4
    assert any("waiting for a running backup" in s for s in statuses)


def test_update_gives_up_when_backup_never_finishes(fake_update, monkeypatch):
    name, extracted = fake_update
    monkeypatch.setattr(sched, "UPDATE_WAIT_SECONDS", 0.3)
    with server_svc.instance_operation(name, "backup"):
        out, _ = run_update_all(instance_filter=[name], graceful=True)
        assert extracted == []
        assert name in out["details"]["skipped"]
        out, _ = run_update()
        assert out["ok"] is False and extracted == []


# ---------------------------------------------------------------------------
# Running server: Hytale world snapshot, never a copy of live files
# ---------------------------------------------------------------------------

SNAPSHOT_SERVER = """
    import os, sys
    print("ready", flush=True)
    for line in sys.stdin:
        cmd = line.strip()
        if cmd == "backup":
            folder = os.path.join(os.getcwd(), "backups")
            os.makedirs(folder, exist_ok=True)
            tmp = os.path.join(folder, "2026-12-16_03-00-00.zip.tmp")
            with open(tmp, "wb") as f:
                f.write(b"PK\\x05\\x06" + b"\\x00" * 18)
            os.replace(tmp, tmp[: -len(".tmp")])
            print("backup complete", flush=True)
        elif cmd == "stop":
            sys.exit(0)
    """

DEAF_SERVER = """
    import sys
    print("ready", flush=True)
    for line in sys.stdin:
        if line.strip() == "stop":
            sys.exit(0)
    """


@pytest.fixture
def running(root, monkeypatch):
    monkeypatch.setattr(ports, "assign_port_for_instance", lambda name: (5520, 5620))
    monkeypatch.setattr(nitrado, "set_webserver_port_from_game", lambda *a, **k: None)
    monkeypatch.setattr(java_util, "get_java_executable", lambda: sys.executable)
    monkeypatch.setattr(sched, "BOOT_GRACE_SECONDS", 0.0)
    started: list[str] = []

    def start(name, script, extra_args):
        make_instance(root, name)
        monkeypatch.setattr(
            server_svc,
            "_build_java_cmd",
            lambda n, p, java_exe="java": [
                sys.executable,
                "-c",
                textwrap.dedent(script),
                *extra_args,
            ],
        )
        lines: list[str] = []
        assert server_svc.start(name, on_output=lines.append) is not None
        deadline = time.monotonic() + 15
        while "ready" not in lines:
            assert time.monotonic() < deadline, lines
            time.sleep(0.02)
        started.append(name)
        return lines

    yield start
    for name in started:
        server_svc.stop(name, timeout=5)


def test_running_server_gets_world_snapshot(root, running):
    running("Alpha", SNAPSHOT_SERVER, ["--backup-dir", "backups"])
    sched.set_settings("Alpha", {"mode": "interval", "interval_hours": 1})
    assert sched.get_status("Alpha")["running_backup_method"] == "world_snapshot"
    result = sched.run_backup("Alpha")
    assert result["status"] == "ok", result
    assert result["kind"] == "world_snapshot"
    assert result["backup"] == "2026-12-16_03-00-00.zip"
    # No full copy of the live files was made.
    assert bk.list_backups_for_instance("Alpha") == []


def test_running_server_without_backup_dir_is_skipped(root, running):
    running("Alpha", SNAPSHOT_SERVER, [])
    result = sched.run_backup("Alpha")
    assert result["status"] == "skipped"
    assert result["reason"] == "running_no_world_backup_dir"
    assert bk.list_backups_for_instance("Alpha") == []
    assert not (root / "Alpha" / "Server" / "backups").exists()
    assert sched.get_state("Alpha")["last_result"]["status"] == "skipped"


def test_world_snapshot_that_never_appears_fails(root, running, monkeypatch):
    monkeypatch.setattr(sched, "WORLD_SNAPSHOT_TIMEOUT_SECONDS", 1.0)
    monkeypatch.setattr(sched, "WORLD_SNAPSHOT_POLL_SECONDS", 0.1)
    running("Alpha", DEAF_SERVER, ["--backup-directory=backups"])
    result = sched.run_backup("Alpha")
    assert result["status"] == "failed"
    assert "did not write" in result["message"]


@pytest.mark.parametrize(
    "tokens, expected",
    [
        (["--backup", "--backup-dir", "backups"], "backups"),
        (["--backup-directory", "D:/snaps"], "D:/snaps"),
        (["--backup-directory=snaps"], "snaps"),
        (["--backup-d", "x"], "x"),
        (["--backup-frequency", "30"], None),
        (["--backup-dir"], None),
        (["--backup-dir", "a", "--backup-dir=b"], "b"),
        (["--backup-directoryx", "a"], None),
        ([], None),
    ],
)
def test_backup_dir_from_args(tokens, expected):
    assert sched.backup_dir_from_args(tokens) == expected


def test_backup_dir_from_server_config(root):
    name = make_instance(root)
    cfg = {"Backup": {"Enabled": False, "Directory": "my-backups"}}
    (root / name / "Server" / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
    assert sched.world_backup_dir(name) == os.path.normpath(
        str(root / name / "Server" / "my-backups")
    )


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------


@pytest.fixture
def client(root):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.backup_schedule import router

    app = FastAPI()
    app.include_router(router, prefix="/api/backup-schedule")
    return TestClient(app)


def test_api_settings_and_status(client, root):
    name = make_instance(root)
    r = client.put(
        f"/api/backup-schedule/{name}",
        json={"mode": "daily", "daily_time": "14:30", "keep_last": 5, "keep_days": 14},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["settings"]["mode"] == "daily" and body["enabled"] is True
    assert body["next_run_at"] and body["next_run_in_seconds"] <= 24 * 3600
    assert body["last_run_at"] is None and body["last_result"] is None
    assert body["running_backup_method"] == "unavailable"

    listing = client.get("/api/backup-schedule").json()
    assert list(listing["instances"]) == [name]


@pytest.mark.parametrize(
    "payload, code",
    [
        ({"mode": "weekly"}, 400),
        ({"interval_hours": 0}, 400),
        ({"daily_time": "25:00"}, 400),
        ({"keep_last": 0}, 400),
        ({"nope": 1}, 422),
    ],
)
def test_api_rejects_invalid_settings(client, root, payload, code):
    name = make_instance(root)
    assert client.put(f"/api/backup-schedule/{name}", json=payload).status_code == code
    assert sched.get_settings(name)["mode"] == "off"


def test_api_unknown_or_bad_instance(client, root):
    assert client.get("/api/backup-schedule/Nope").status_code == 404
    assert client.put("/api/backup-schedule/..", json={}).status_code in (400, 404)


def test_api_run_now_needs_scheduler(client, root):
    name = make_instance(root)
    assert client.post(f"/api/backup-schedule/{name}/run").status_code == 409


# ---------------------------------------------------------------------------
# Review follow-ups
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "updated,waits", [("__update_all__", True), ("", True), ("SELF", True), ("Other", False)]
)
def test_backups_wait_a_grace_period_after_an_update(root, monkeypatch, updated, waits):
    name = make_instance(root)
    updater._set_update_in_progress(name if updated == "SELF" else updated)
    updater._set_update_in_progress(None)  # update just ended
    assert sched.busy_reason(name) == ("updating" if waits else None)
    monkeypatch.setattr(sched, "POST_UPDATE_GRACE_SECONDS", 0.0)
    assert sched.busy_reason(name) is None


def test_unsaved_state_does_not_rerun_the_backup(root, monkeypatch):
    name = make_instance(root)
    sched.set_settings(name, {"mode": "interval", "interval_hours": 1})
    t0 = time.time()
    sched._update_state(name, enabled_at=t0 - 2 * 3600)

    def disk_full(*a, **k):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(sched, "_update_state", disk_full)
    monkeypatch.setattr(sched, "_apply_retention", disk_full)
    result = sched.tick(now=t0)[0][1]
    assert result["status"] == "ok" and "retention_error" in result
    assert sched.tick(now=t0 + 30) == []  # not again: the attempt is remembered
    assert sched.tick(now=t0 + 60) == []
    assert len(scheduled_folders(root, name)) == 1


def test_one_failing_instance_does_not_stop_the_others(root, monkeypatch):
    first, second = make_instance(root, "Aa"), make_instance(root, "Bb")
    t0 = time.time()
    for name in (first, second):
        sched.set_settings(name, {"mode": "interval", "interval_hours": 1})
        sched._update_state(name, enabled_at=t0 - 2 * 3600)
    real_run = sched.run_backup

    def run(name, now=None):
        if name == first:
            raise RuntimeError("unexpected")
        return real_run(name, now=now)

    monkeypatch.setattr(sched, "run_backup", run)
    assert [n for n, r in sched.tick(now=t0)] == [second]


def test_rename_into_place_retries_a_locked_folder(root, monkeypatch):
    name = make_instance(root)
    monkeypatch.setattr(bk, "_RENAME_RETRY_DELAYS", (0.01, 0.01, 0.01))
    real_rename = os.rename
    calls = []

    def flaky_rename(src, dst):
        calls.append(dst)
        if len(calls) <= 2:
            raise PermissionError(5, "Access is denied (antivirus scanning)")
        return real_rename(src, dst)

    monkeypatch.setattr(bk.os, "rename", flaky_rename)
    entry = bk.create_backup_for_instance(name, label="mine")
    assert len(calls) == 3 and entry.label == "mine"
    assert [e.folder_name for e in bk.list_backups_for_instance(name)] == [entry.folder_name]


def test_tick_cleans_staging_of_unscheduled_instances(root, monkeypatch):
    name = make_instance(root)  # no schedule
    stale = root / name / "backups" / ".incomplete-999999-backup_x"
    stale.mkdir(parents=True)
    monkeypatch.setattr(server_svc, "_pid_alive", lambda pid: False)
    sched.tick()
    assert not stale.exists()


def test_run_now_for_deleted_instance_leaves_no_state(root):
    name = make_instance(root)
    sched._run_now.add(name)
    sched.purge_state(name)
    assert name not in sched._run_now
    sched._run_now.add("Ghost")
    results = sched.tick()
    assert results == [
        ("Ghost", {"status": "skipped", "message": "The instance no longer exists."})
    ]
    assert sched.get_state("Ghost") == {} and "Ghost" not in sched._run_now


RESTARTS_WITH_8 = """
    import os, sys, time
    marker = os.path.join(os.getcwd(), "restarted")
    print("ready", flush=True)
    if not os.path.exists(marker):
        open(marker, "w").close()
        time.sleep(0.3)
        sys.exit(8)
    for line in sys.stdin:
        if line.strip() == "stop":
            sys.exit(0)
    """


def test_exit_code_8_restart_never_looks_stopped(root, running, monkeypatch):
    # Slow the registry write, where the instance used to look stopped.
    real_write = server_svc._write_running_registry

    def slow_write():
        time.sleep(0.05)
        real_write()

    monkeypatch.setattr(server_svc, "_write_running_registry", slow_write)
    seen_stopped = []
    done = threading.Event()

    def watch():
        seen_up = False
        while not done.is_set():
            # What run_backup decides on: "stopped and not busy" means a full copy.
            up = server_svc.is_instance_running("Alpha")
            seen_up = seen_up or up
            if seen_up and not up and sched.busy_reason("Alpha") is None:
                seen_stopped.append(time.monotonic())
            time.sleep(0.002)

    watcher = threading.Thread(target=watch)
    watcher.start()
    lines = running("Alpha", RESTARTS_WITH_8, [])
    deadline = time.monotonic() + 15
    while lines.count("ready") < 2:
        assert time.monotonic() < deadline, lines
        time.sleep(0.02)
    done.set()
    watcher.join()
    assert seen_stopped == []


def test_exit_code_8_relaunch_waits_for_a_held_backup(root, running):
    lines = running("Alpha", RESTARTS_WITH_8, [])
    # The first process exits with 8 at once; hold the instance before the relaunch.
    op = server_svc.instance_operation("Alpha", "backup")
    op.__enter__()
    released = threading.Event()

    def release():
        time.sleep(0.5)
        released.set()
        op.__exit__(None, None, None)

    threading.Thread(target=release).start()
    deadline = time.monotonic() + 15
    while lines.count("ready") < 2:
        assert time.monotonic() < deadline, lines
        time.sleep(0.01)
    assert released.is_set(), "relaunched while the backup still held the instance"


def test_stop_during_the_relaunch_wait_cancels_it_promptly(root, running):
    """Exit code 8 while a backup holds the instance: the relaunch waits, and a
    Stop pressed meanwhile ends that wait at once instead of after the backup."""
    lines = running("Alpha", RESTARTS_WITH_8, [])
    # The first process exits with 8 after 0.3 s; hold the instance before that.
    op = server_svc.instance_operation("Alpha", "backup")
    op.__enter__()
    try:
        deadline = time.monotonic() + 15
        while not any("Waiting for a backup" in line for line in lines):
            assert time.monotonic() < deadline, lines
            time.sleep(0.01)
        started = time.monotonic()
        assert server_svc.stop("Alpha", timeout=5)
        while not any("asked to stop" in line for line in lines):
            assert time.monotonic() < deadline, lines
            time.sleep(0.01)
        assert time.monotonic() - started < 3  # not held until the backup ends
        assert lines.count("ready") == 1
        assert not server_svc.is_instance_running("Alpha")
    finally:
        op.__exit__(None, None, None)
