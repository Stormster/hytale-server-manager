"""Graceful stop: a server that is still saving after `stop` must not be
killed before the graceful timeout, stop() must return as soon as it exits,
and stop_all() must stop servers in parallel. Small Python children stand in
for the JVM; they exit with code 7 on their own, so a different code means
they were killed (taskkill gives 1 on Windows, SIGTERM -15 on POSIX)."""

import sys
import textwrap
import threading
import time

import pytest

import services.nitrado_plugins as nitrado
import services.ports as ports
import services.server as server_svc
import services.settings as settings
import utils.java as java_util

CLEAN_EXIT = 7


def saver(save_seconds: float, exit_code: int = CLEAN_EXIT) -> str:
    """Exits `save_seconds` after it reads `stop` (a world save that takes that long)."""
    return f"""
        import sys, time
        print("ready", flush=True)
        for line in sys.stdin:
            if line.strip() == "stop":
                print("saving", flush=True)
                time.sleep({save_seconds})
                print("saved", flush=True)
                sys.exit({exit_code})
        """


# Reads `stop` and carries on: a hung server.
IGNORES_STOP = """
    import sys, time
    print("ready", flush=True)
    for line in sys.stdin:
        pass
    while True:
        time.sleep(1)
    """


@pytest.fixture
def servers(monkeypatch, tmp_path):
    settings_dir = tmp_path / "appdata" / "HytaleServerManager"
    settings_dir.mkdir(parents=True)
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)
    root = tmp_path / "servers"
    root.mkdir()
    settings.set_root_dir(str(root))

    scripts: dict[str, str] = {}
    monkeypatch.setattr(ports, "assign_port_for_instance", lambda name: (5520, 5620))
    monkeypatch.setattr(nitrado, "set_webserver_port_from_game", lambda *a, **k: None)
    monkeypatch.setattr(java_util, "get_java_executable", lambda: sys.executable)
    monkeypatch.setattr(
        server_svc,
        "_build_java_cmd",
        lambda name, port, java_exe="java": [sys.executable, "-c", textwrap.dedent(scripts[name])],
    )
    monkeypatch.setattr(server_svc, "get_players", lambda: None)

    kills: list[int] = []
    real_kill = server_svc._kill_process_tree

    def counting_kill(proc):
        kills.append(proc.pid)
        real_kill(proc)

    monkeypatch.setattr(server_svc, "_kill_process_tree", counting_kill)

    class Harness:
        def __init__(self):
            self.kills = kills
            self.lines: dict[str, list[str]] = {}
            self.exit_codes: dict[str, int] = {}
            self.done: dict[str, threading.Event] = {}

        def start(self, name: str, script: str, wait_ready: bool = True) -> None:
            (root / name / "Server").mkdir(parents=True, exist_ok=True)
            scripts[name] = script
            lines = self.lines.setdefault(name, [])
            done = self.done.setdefault(name, threading.Event())

            def on_done(rc):
                self.exit_codes[name] = rc
                done.set()

            assert server_svc.start(name, on_output=lines.append, on_done=on_done) is not None
            if not wait_ready:
                return
            deadline = time.monotonic() + 15
            while "ready" not in lines:
                assert time.monotonic() < deadline, f"{name} never became ready: {lines}"
                time.sleep(0.02)

        def wait_done(self, name: str, timeout: float = 15) -> int:
            assert self.done[name].wait(timeout), f"{name} worker did not finish"
            return self.exit_codes[name]

    yield Harness()

    with server_svc._server_lock:
        entries = list(server_svc._server_processes.values())
    for entry in entries:
        try:
            entry.process.kill()
        except OSError:
            pass
    for entry in entries:
        try:
            entry.process.wait(timeout=5)
        except Exception:
            pass
    server_svc._stop_jobs.clear()
    server_svc._stop_requested.clear()


def test_slow_save_within_default_timeout_is_not_killed(servers):
    # The old stop() killed after 8 s. A 20 s save under the default window
    # must finish on its own, and stop() must return right after it exits.
    servers.start("Big", saver(20))
    t0 = time.monotonic()
    assert server_svc.stop("Big") is True
    elapsed = time.monotonic() - t0

    assert servers.kills == []
    assert servers.wait_done("Big") == CLEAN_EXIT
    assert "saved" in servers.lines["Big"]
    assert 19 <= elapsed < 25, elapsed
    assert server_svc.DEFAULT_STOP_TIMEOUT_SECONDS > 20


def test_stop_returns_as_soon_as_the_process_exits(servers):
    servers.start("Quick", saver(0.5))
    t0 = time.monotonic()
    assert server_svc.stop("Quick", timeout=30) is True
    assert time.monotonic() - t0 < 5
    assert servers.kills == []
    assert servers.wait_done("Quick") == CLEAN_EXIT


def test_server_ignoring_stop_is_killed_after_the_timeout(servers):
    servers.start("Hung", IGNORES_STOP)
    t0 = time.monotonic()
    assert server_svc.stop("Hung", timeout=1.5) is True
    elapsed = time.monotonic() - t0

    assert elapsed >= 1.5
    assert len(servers.kills) == 1
    assert servers.wait_done("Hung") != CLEAN_EXIT
    assert any("did not stop within" in line for line in servers.lines["Hung"])
    assert not server_svc.is_instance_running("Hung")


def test_stop_all_stops_servers_in_parallel(servers):
    for name in ("A", "B", "C"):
        servers.start(name, saver(3))
    t0 = time.monotonic()
    assert server_svc.stop_all(timeout=30) is True
    elapsed = time.monotonic() - t0

    # Sequential would take ~9 s.
    assert 2.5 <= elapsed < 6, elapsed
    assert servers.kills == []
    for name in ("A", "B", "C"):
        assert servers.wait_done(name) == CLEAN_EXIT
    assert server_svc.get_running_instances() == []


def test_stop_all_hung_servers_take_one_timeout(servers):
    for name in ("A", "B", "C"):
        servers.start(name, IGNORES_STOP)
    t0 = time.monotonic()
    assert server_svc.stop_all(timeout=4) is True
    elapsed = time.monotonic() - t0

    # Sequential would take 3 x (4 s + kill) >= 12 s.
    assert 4 <= elapsed < 8, elapsed
    assert len(servers.kills) == 3


def test_stopping_state_is_visible_in_status(servers):
    from api import server as server_api

    servers.start("Saving", saver(3))
    before = server_api.status()
    [entry] = before["running_instances"]
    assert entry["stopping"] is False
    assert entry["stop_elapsed_seconds"] is None
    assert entry["stop_timeout_seconds"] == server_svc.DEFAULT_STOP_TIMEOUT_SECONDS

    assert server_svc.request_stop("Saving", timeout=30) is True
    deadline = time.monotonic() + 5
    while server_svc.get_stop_progress("Saving") is None:
        assert time.monotonic() < deadline
        time.sleep(0.02)
    time.sleep(0.5)

    during = server_api.status()
    # Still listed and running, so every busy check keeps holding.
    assert during["running"] is True
    [entry] = during["running_instances"]
    assert entry["name"] == "Saving"
    assert entry["stopping"] is True
    assert entry["stop_timeout_seconds"] == 30
    assert 0 < entry["stop_elapsed_seconds"] < 30

    assert servers.wait_done("Saving") == CLEAN_EXIT
    deadline = time.monotonic() + 5
    while server_svc.get_stop_progress("Saving") is not None:
        assert time.monotonic() < deadline
        time.sleep(0.02)
    after = server_api.status()
    assert after["running_instances"] == []
    assert servers.kills == []


def test_request_stop_returns_immediately(servers):
    servers.start("Slow", saver(2))
    t0 = time.monotonic()
    assert server_svc.request_stop("Slow", timeout=30) is True
    assert time.monotonic() - t0 < 0.5
    # A second request joins the stop in progress instead of starting another.
    assert server_svc.request_stop("Slow", timeout=30) is True
    assert servers.wait_done("Slow") == CLEAN_EXIT
    assert servers.lines["Slow"].count("saving") == 1
    assert servers.kills == []
    assert server_svc.request_stop("Slow") is False  # no longer running


def test_concurrent_stops_join_one_stop_and_kill_once(servers):
    servers.start("Hung", IGNORES_STOP)
    results = []

    def stopper():
        results.append(server_svc.stop("Hung", timeout=2))

    threads = [threading.Thread(target=stopper) for _ in range(3)]
    for t in threads:
        t.start()
        time.sleep(0.1)
    for t in threads:
        t.join(30)

    assert results == [True, True, True]
    assert len(servers.kills) == 1
    stopping_lines = [
        line for line in servers.lines["Hung"] if line.startswith("[Manager] Stopping")
    ]
    assert len(stopping_lines) == 1


def test_force_stop_kills_a_stop_in_progress_at_once(servers):
    servers.start("Hung", IGNORES_STOP)
    assert server_svc.request_stop("Hung", timeout=60) is True
    deadline = time.monotonic() + 5
    while server_svc.get_stop_progress("Hung") is None:
        assert time.monotonic() < deadline
        time.sleep(0.02)

    t0 = time.monotonic()
    assert server_svc.stop("Hung", force=True) is True
    assert time.monotonic() - t0 < 10
    assert servers.wait_done("Hung") != CLEAN_EXIT
    assert any("Force-stopping" in line for line in servers.lines["Hung"])
    deadline = time.monotonic() + 5
    while server_svc.get_stop_progress("Hung") is not None:
        assert time.monotonic() < deadline
        time.sleep(0.02)


def test_exit_code_8_during_stop_does_not_restart(servers):
    # rc 8 asks the launcher to restart (update applied); after a user stop
    # it must not bring the server back.
    servers.start("Upd", saver(0.5, exit_code=8))
    assert server_svc.stop("Upd", timeout=30) is True
    assert servers.wait_done("Upd") == 8
    time.sleep(0.5)
    assert not server_svc.is_instance_running("Upd")
    assert sum(1 for line in servers.lines["Upd"] if line.startswith("[Launcher] Starting")) == 1


def test_stop_timeout_setting_is_per_instance_and_clamped(servers):
    assert server_svc.get_stop_timeout("X") == server_svc.DEFAULT_STOP_TIMEOUT_SECONDS
    settings.set_instance_server_settings("X", {"stop_timeout_seconds": 45})
    assert server_svc.get_stop_timeout("X") == 45
    settings.set_instance_server_settings("X", {"stop_timeout_seconds": 1})
    assert server_svc.get_stop_timeout("X") == server_svc.MIN_STOP_TIMEOUT_SECONDS
    settings.set_instance_server_settings("X", {"stop_timeout_seconds": 99999})
    assert server_svc.get_stop_timeout("X") == server_svc.MAX_STOP_TIMEOUT_SECONDS
    settings.set_instance_server_settings("X", {"stop_timeout_seconds": "nonsense"})
    assert server_svc.get_stop_timeout("X") == server_svc.DEFAULT_STOP_TIMEOUT_SECONDS
    settings.set_instance_server_settings("X", {"stop_timeout_seconds": None})
    assert server_svc.get_stop_timeout("X") == server_svc.DEFAULT_STOP_TIMEOUT_SECONDS
    # Saving RAM settings (what the UI sends) keeps the stop timeout.
    settings.set_instance_server_settings("X", {"stop_timeout_seconds": 120})
    settings.set_instance_server_settings(
        "X", {"ram_min_gb": 2, "ram_max_gb": 4, "startup_args": []}
    )
    assert server_svc.get_stop_timeout("X") == 120


def test_stop_route_without_wait_returns_at_once(servers):
    from api import server as server_api

    servers.start("Route", saver(2))
    t0 = time.monotonic()
    assert server_api.stop({"instance": "Route", "wait": False}) == {"ok": True}
    assert time.monotonic() - t0 < 0.5
    assert servers.wait_done("Route") == CLEAN_EXIT
    assert servers.kills == []


def test_game_server_update_waits_for_the_whole_graceful_stop(monkeypatch):
    """updater.perform_update must not touch files until stop() has returned."""
    import services.updater as updater

    events = []
    running = {"Inst": True}

    def slow_stop(instance_name=None, **_kw):
        events.append("stop-begin")
        time.sleep(1.0)  # a world save
        running[instance_name] = False
        events.append("stop-end")
        return True

    def files(*_a, **_kw):
        events.append("files")
        raise RuntimeError("stop here")

    monkeypatch.setattr(server_svc, "is_running", lambda: running["Inst"])
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: running.get(name, False))
    monkeypatch.setattr(server_svc, "stop", slow_stop)
    monkeypatch.setattr(settings, "get_active_instance", lambda: "Inst")
    monkeypatch.setattr(settings, "get_root_dir", lambda: "")
    monkeypatch.setattr(updater, "_ensure_cached_server", files)

    done = threading.Event()
    th = updater.perform_update(on_done=lambda ok, msg, extra: done.set())
    assert done.wait(10)
    th.join(5)
    assert events == ["stop-begin", "stop-end", "files"]


def test_stop_all_cancels_a_server_that_is_still_starting(servers, monkeypatch):
    # A staged update being copied in: the process isn't up yet. stop_all
    # (Force stop, SIGTERM) must not leave it launching after we return.
    def slow_staged_update(name, on_output=None):
        time.sleep(1.5)
        return False

    monkeypatch.setattr(server_svc, "_apply_staged_update", slow_staged_update)
    servers.start("Coming", saver(0.1), wait_ready=False)
    assert server_svc.is_instance_running("Coming")  # starting

    assert server_svc.stop_all(timeout=10) is True
    assert servers.wait_done("Coming") == 0
    assert "ready" not in servers.lines["Coming"]
    assert any("Start cancelled" in line for line in servers.lines["Coming"])
    assert not server_svc.is_instance_running("Coming")


def test_request_stop_all_covers_a_restart_after_exit_code_8(servers, monkeypatch):
    calls = []

    def staged_update(name, on_output=None):
        calls.append(name)
        if len(calls) > 1:
            time.sleep(1.5)  # the restart is copying an update in
        return False

    monkeypatch.setattr(server_svc, "_apply_staged_update", staged_update)
    # Exits with 8 on its own right after starting: the launcher restarts it.
    servers.start("Loop", 'import sys\nprint("ready", flush=True)\nsys.exit(8)\n')
    deadline = time.monotonic() + 5
    while len(calls) < 2:
        assert time.monotonic() < deadline
        time.sleep(0.02)

    assert server_svc.request_stop_all() == ["Loop"]
    assert servers.wait_done("Loop") == 0
    assert servers.lines["Loop"].count("ready") == 1
    assert any("Start cancelled" in line for line in servers.lines["Loop"])


# ---- A relaunched manager must not start a server an old backend is still stopping ----


def _spawn(*args):
    import subprocess

    return subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", *args])


@pytest.fixture
def registry(monkeypatch, tmp_path):
    path = tmp_path / "running_servers.json"
    monkeypatch.setattr(server_svc, "_registry_path", lambda: str(path))
    procs = []

    def spawn(*args):
        p = _spawn(*args)
        procs.append(p)
        return p

    yield path, spawn
    for p in procs:
        p.kill()
        p.wait(5)


def test_old_backend_still_stopping_blocks_start_and_shows_in_status(servers, registry):
    import json

    from api import server as server_api

    path, spawn = registry
    old_backend = spawn()
    jvm = spawn("HytaleServer.jar")  # looks like a Hytale server to the PID check
    path.write_text(
        json.dumps(
            {
                "manager_pid": old_backend.pid,
                "servers": {"World": {"pid": jvm.pid, "port": 5520}},
            }
        )
    )

    assert server_svc.get_servers_stopping_elsewhere() == {"World": jvm.pid}
    inst, error = server_api._start_preflight("World")
    assert inst is None and error.status_code == 409
    assert b"still stopping from a previous session" in error.body
    assert server_api._start_preflight("Other")[1] is None
    assert server_api.status()["stopping_elsewhere"] == ["World"]

    # Our own writes keep the old backend's entries.
    server_svc._write_running_registry()
    data = json.loads(path.read_text())
    assert data["manager_pid"] == server_svc.os.getpid()
    assert data["other_managers"][str(old_backend.pid)]["servers"]["World"]["pid"] == jvm.pid
    assert server_svc.get_servers_stopping_elsewhere() == {"World": jvm.pid}

    # Startup reconciliation leaves a live manager's servers alone.
    server_svc.reconcile_orphaned_servers()
    assert jvm.poll() is None
    assert server_svc.get_servers_stopping_elsewhere() == {"World": jvm.pid}

    # Once the old backend has finished, the instance can start again.
    jvm.kill()
    jvm.wait(5)
    assert server_svc.get_servers_stopping_elsewhere() == {}
    assert server_api._start_preflight("World")[1] is None


def test_dead_managers_and_unrelated_pids_are_not_stopping_elsewhere(servers, registry):
    import json

    path, spawn = registry
    unrelated = spawn()  # alive, but not a Hytale server (PID reuse guard)
    dead = spawn()
    dead.kill()
    dead.wait(5)
    path.write_text(
        json.dumps(
            {
                "manager_pid": dead.pid,
                "servers": {"Gone": {"pid": unrelated.pid, "port": 5520}},
                "other_managers": {
                    str(unrelated.pid): {"servers": {"Reused": {"pid": unrelated.pid, "port": 1}}}
                },
            }
        )
    )
    assert server_svc.get_servers_stopping_elsewhere() == {}
    # Our write drops the dead manager's entries.
    server_svc._write_running_registry()
    data = json.loads(path.read_text())
    assert str(dead.pid) not in data.get("other_managers", {})


# ---- Nothing writes into an instance an old backend is still stopping ----


@pytest.fixture
def elsewhere(servers, monkeypatch):
    """Instance "Busy" is still being stopped by another live manager backend."""
    monkeypatch.setattr(server_svc, "get_servers_stopping_elsewhere", lambda: {"Busy": 4242})
    root = settings.get_root_dir()
    for name in ("Busy", "Free"):
        server_dir = __import__("pathlib").Path(root) / name / "Server"
        server_dir.mkdir(parents=True, exist_ok=True)
        (server_dir / "world.dat").write_text("live world")
    return root


def test_single_update_refuses_and_touches_nothing(elsewhere, monkeypatch):
    import services.updater as updater

    touched = []
    monkeypatch.setattr(settings, "get_active_instance", lambda: "Busy")
    monkeypatch.setattr(server_svc, "stop", lambda *a, **k: touched.append("stop"))
    monkeypatch.setattr(
        updater, "_ensure_cached_server", lambda *a, **k: touched.append("download")
    )
    monkeypatch.setattr(
        updater, "_extract_server_zip_to_instance", lambda *a, **k: touched.append("extract")
    )
    result = {}
    done = threading.Event()

    def on_done(ok, msg, extra):
        result.update(ok=ok, msg=msg)
        done.set()

    th = updater.perform_update(on_done=on_done)
    assert done.wait(10)
    th.join(5)
    assert result == {"ok": False, "msg": server_svc.STOPPING_ELSEWHERE_MESSAGE}
    assert touched == []
    assert updater.get_update_in_progress() is None


def test_update_all_skips_that_instance_and_updates_the_rest(elsewhere, monkeypatch):
    import services.updater as updater

    extracted = []
    monkeypatch.setattr(
        updater,
        "get_all_instances_update_status",
        lambda: {
            "instances": {
                "Busy": {"update_available": True, "installed_patchline": "release"},
                "Free": {"update_available": True, "installed_patchline": "release"},
            }
        },
    )
    monkeypatch.setattr(updater, "_ensure_cached_server", lambda *a, **k: "server.zip")
    monkeypatch.setattr(updater.dl, "print_version", lambda patchline: (0, "2026.01.01"))
    monkeypatch.setattr(
        updater,
        "_extract_server_zip_to_instance",
        lambda zip_path, inst_dir: extracted.append(inst_dir),
    )
    monkeypatch.setattr(updater, "save_version_for_instance", lambda *a, **k: None)
    statuses, result = [], {}
    done = threading.Event()

    def on_done(ok, msg, extra):
        result.update(ok=ok, msg=msg, extra=extra)
        done.set()

    # The addon's scheduler calls it this way.
    th = updater.perform_update_all(
        on_status=statuses.append, on_done=on_done, graceful=True, skip_backup=True
    )
    assert done.wait(10)
    th.join(5)
    assert [__import__("os").path.basename(p) for p in extracted] == ["Free"]
    assert result["ok"] is True
    assert result["extra"]["updated"] == ["Free"]
    assert result["extra"]["skipped"] == ["Busy"]
    assert result["extra"]["errors"] == [f"Busy: {server_svc.STOPPING_ELSEWHERE_MESSAGE}"]
    assert any("Busy: skipped" in s for s in statuses)


def test_delete_and_rename_refuse(elsewhere):
    import os

    import services.instances as instances

    with pytest.raises(ValueError, match="still stopping from a previous session"):
        instances.delete_instance("Busy", delete_files=True)
    with pytest.raises(ValueError, match="still stopping from a previous session"):
        instances.rename_instance("Busy", "Renamed")
    assert os.path.isfile(os.path.join(elsewhere, "Busy", "Server", "world.dat"))
    assert not os.path.exists(os.path.join(elsewhere, "Renamed"))


def test_backup_restores_refuse(elsewhere, monkeypatch, tmp_path):
    import os
    import types

    import services.backup as backup

    monkeypatch.setattr(settings, "get_active_instance", lambda: "Busy")
    saved = tmp_path / "backup" / "Server"
    saved.mkdir(parents=True)
    (saved / "HytaleServer.jar").write_text("jar")
    entry = types.SimpleNamespace(has_server=True, path=str(tmp_path / "backup"))

    with pytest.raises(ValueError, match="still stopping from a previous session"):
        backup.restore_backup(entry)
    with pytest.raises(ValueError, match="still stopping from a previous session"):
        backup.restore_hytale_world_backup("snapshot.zip")
    with open(os.path.join(elsewhere, "Busy", "Server", "world.dat")) as f:
        assert f.read() == "live world"
