"""Crash auto-restart: small Python children stand in for the JVM and crash on
purpose. A crash is restarted with backoff up to MAX_ATTEMPTS; anything that is
not a crash (clean exit, requested stop even if force-killed, exit code 8, a
console `stop`, an exit during an update) never is; and a manual start or stop,
"stop restarting", a restore, delete or rename, or shutdown cancels a pending
restart. Guards are re-checked when the restart fires."""

import asyncio
import sys
import textwrap
import threading
import time

import pytest

import services.autorestart as ar
import services.nitrado_plugins as nitrado
import services.ports as ports
import services.server as server_svc
import services.settings as settings
import services.updater as updater
import utils.java as java_util


def crasher(after: float = 0.0, code: int = 3) -> str:
    return f"""
        import sys, time
        print("ready", flush=True)
        print("Exception in server tick: boom", flush=True)
        time.sleep({after})
        sys.exit({code})
        """


def stays_up(stop_code: int = 0) -> str:
    return f"""
        import sys
        print("ready", flush=True)
        for line in sys.stdin:
            if line.strip().lstrip("/") == "stop":
                sys.exit({stop_code})
        """


IGNORES_STOP = """
    import sys, time
    print("ready", flush=True)
    for line in sys.stdin:
        pass
    while True:
        time.sleep(1)
    """


@pytest.fixture
def env(monkeypatch, tmp_path):
    settings_dir = tmp_path / "appdata"
    settings_dir.mkdir()
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)
    root = tmp_path / "servers"
    root.mkdir()
    settings.set_root_dir(str(root))

    monkeypatch.setattr(ar, "_states", {})
    monkeypatch.setattr(ar, "_shutting_down", False)
    monkeypatch.setattr(ar, "_starter", None)
    monkeypatch.setattr(ar, "BACKOFF_SECONDS", (0.2, 0.2, 0.2, 0.2, 0.2))
    monkeypatch.setattr(ar, "POSTPONE_SECONDS", 0.1)
    events: list[tuple[str, dict]] = []
    real_publish = ar.publish

    def recording_publish(event_type, payload):
        events.append((event_type, dict(payload)))
        return real_publish(event_type, payload)

    monkeypatch.setattr(ar, "publish", recording_publish)

    scripts: dict[str, list[str]] = {}
    monkeypatch.setattr(ports, "assign_port_for_instance", lambda name: (5520, 5620))
    monkeypatch.setattr(nitrado, "set_webserver_port_from_game", lambda *a, **k: None)
    monkeypatch.setattr(java_util, "get_java_executable", lambda: sys.executable)
    monkeypatch.setattr(server_svc, "get_servers_stopping_elsewhere", lambda: {})
    monkeypatch.setattr(server_svc, "_per_instance_exit", {})

    def build(name, port, java_exe="java"):
        # Each launch takes the next script; the last one repeats.
        queue = scripts[name]
        script = queue.pop(0) if len(queue) > 1 else queue[0]
        return [sys.executable, "-c", textwrap.dedent(script)]

    monkeypatch.setattr(server_svc, "_build_java_cmd", build)

    class Env:
        def __init__(self):
            self.events = events
            self.root = root
            self.lines: dict[str, list[str]] = {}
            self.launches: dict[str, int] = {}

        def start(self, name, *script_seq):
            (root / name / "Server").mkdir(parents=True, exist_ok=True)
            scripts[name] = list(script_seq)
            lines = self.lines.setdefault(name, [])
            assert server_svc.start(name, on_output=lines.append) is not None

        def wait(self, predicate, timeout=15.0, what="condition"):
            deadline = time.monotonic() + timeout
            while not predicate():
                assert time.monotonic() < deadline, f"timed out waiting for {what}: {self.events}"
                time.sleep(0.02)

        def state(self, name):
            return ar.get_status().get(name)

        def types(self, name=None):
            return [t for t, p in self.events if name is None or p["instance"] == name]

        def wait_ready(self, name, count=1):
            self.wait(
                lambda: self.lines[name].count("ready") >= count, what=f"{name} ready x{count}"
            )

    yield Env()

    # Block restarts, kill what runs, and wait for every worker to report its
    # exit, so nothing leaks into the next test.
    ar.shutdown()
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        with server_svc._server_lock:
            entries = list(server_svc._server_processes.values())
            starting = bool(server_svc._starting)
        if not entries and not starting:
            break
        for entry in entries:
            try:
                entry.process.kill()
                entry.process.wait(timeout=5)
            except OSError:
                pass
            entry.thread.join(10)
        time.sleep(0.05)
    updater._set_update_in_progress(None)


def test_crash_is_restarted_with_console_tail(env):
    env.start("A", crasher(), stays_up())
    env.wait(lambda: "crashed" in env.types(), what="crash")
    crash = next(p for t, p in env.events if t == "crashed")
    assert crash["last_exit_code"] == 3
    assert crash["attempt"] == 1 and crash["max_attempts"] == ar.MAX_ATTEMPTS
    assert crash["restart_at"] is not None
    assert "Exception in server tick: boom" in crash["log_tail"]
    env.wait_ready("A", 2)
    env.wait(lambda: server_svc.is_instance_running("A"), what="restart")
    assert env.types() == ["crashed", "restarting"]
    st = env.state("A")
    assert st["crashed"] is False and st["attempt"] == 1


def test_crash_loop_gives_up_after_max_attempts(env):
    env.start("A", crasher())
    env.wait(
        lambda: "gave_up" in env.types() or env.state("A") and env.state("A")["gave_up"],
        what="give up",
    )
    env.wait(lambda: not server_svc.is_instance_running("A"), what="down")
    time.sleep(0.6)  # no further restart after giving up
    assert env.types().count("restarting") == ar.MAX_ATTEMPTS
    assert env.lines["A"].count("ready") == ar.MAX_ATTEMPTS + 1
    st = env.state("A")
    assert st["gave_up"] and st["crashed"] and not st["restart_pending"]


def test_stable_uptime_resets_the_series(env, monkeypatch):
    monkeypatch.setattr(ar, "STABLE_UPTIME_SECONDS", 0.3)
    env.start("A", crasher(after=0.5))
    env.wait(
        lambda: env.lines["A"].count("ready") >= ar.MAX_ATTEMPTS + 2,
        timeout=30,
        what="more launches than the cap",
    )
    assert "gave_up" not in env.types()
    assert all(p["attempt"] == 1 for t, p in env.events if t == "crashed")
    ar.cancel("A")


@pytest.mark.parametrize("code", [0, 8, 130])
def test_clean_exit_and_restart_code_are_not_crashes(env, code):
    """0 = /stop or an in-game stop, 8 = Hytale's restart for an update (done by
    the worker itself), 130 = SIGINT (Ctrl-C in a terminal)."""
    env.start("A", crasher(code=code), stays_up())
    if code == 8:
        # Exit code 8 is Hytale's own restart, done by the worker.
        env.wait_ready("A", 2)
        assert server_svc.stop("A", timeout=5)
    else:
        env.wait(lambda: server_svc._per_instance_exit.get("A", (0, None))[1] == code, what="exit")
    time.sleep(0.5)
    assert env.types() == []
    assert not server_svc.is_instance_running("A")


def test_requested_stop_ending_in_force_kill_is_not_a_crash(env):
    env.start("A", IGNORES_STOP)
    env.wait_ready("A")
    assert server_svc.stop("A", timeout=0.3)  # times out, then kills (exit code != 0)
    env.wait(lambda: "A" in server_svc._per_instance_exit, what="worker exit")
    code = server_svc._per_instance_exit["A"][1]
    assert code != 0
    time.sleep(0.5)
    assert env.types() == [] and not server_svc.is_instance_running("A")


def test_console_stop_with_nonzero_exit_is_not_a_crash(env):
    env.start("A", stays_up(stop_code=5))
    env.wait_ready("A")
    assert server_svc.send_command("stop\n", "A")
    env.wait(lambda: not server_svc.is_instance_running("A"), what="exit")
    time.sleep(0.5)
    assert env.types() == []


def test_crash_during_update_is_not_restarted(env):
    updater._set_update_in_progress("__update_all__")
    env.start("A", crasher(after=0.2))
    env.wait(lambda: "A" in server_svc._per_instance_exit, what="exit")
    time.sleep(0.5)
    assert env.types() == []


@pytest.mark.parametrize("code,reason", [(5, "missing_plugin"), (10, "verify_error")])
def test_unfixable_exit_is_reported_not_restarted(env, code, reason):
    env.start("A", crasher(code=code), stays_up())
    env.wait(lambda: "crashed" in env.types(), what="crash")
    time.sleep(0.6)
    assert env.types() == ["crashed"]
    st = env.state("A")
    assert st["crashed"] and not st["restart_pending"] and not st["gave_up"]
    assert st["last_exit_code"] == code and st["exit_reason"] == reason
    assert "would not fix" in st["message"]
    assert st["attempt"] == 0
    assert not server_svc.is_instance_running("A")


def test_crash_payload_names_the_exit_reason(env):
    env.start("A", crasher(code=1), stays_up())
    env.wait(lambda: "crashed" in env.types(), what="crash")
    crash = next(p for t, p in env.events if t == "crashed")
    assert crash["last_exit_code"] == 1 and crash["exit_reason"] == "crash"
    env.wait_ready("A", 2)  # /stop --crash (exit 1) is restarted


def test_disabled_reports_crash_without_restart(env):
    ar.set_enabled("A", False)
    env.start("A", crasher(), stays_up())
    env.wait(lambda: "crashed" in env.types(), what="crash")
    time.sleep(0.6)
    assert env.types() == ["crashed"]
    st = env.state("A")
    assert st["crashed"] and not st["restart_pending"] and st["enabled"] is False
    assert not server_svc.is_instance_running("A")


@pytest.mark.parametrize("how", ["cancel", "request_stop", "stop", "disable"])
def test_pending_restart_is_cancelled(env, monkeypatch, how):
    monkeypatch.setattr(ar, "BACKOFF_SECONDS", (1.0,) * 5)
    env.start("A", crasher(), stays_up())
    env.wait(lambda: env.state("A") and env.state("A")["restart_pending"], what="pending")
    if how == "cancel":
        assert ar.cancel("A")
    elif how == "request_stop":
        assert server_svc.request_stop("A") is False  # not running; cancels anyway
    elif how == "stop":
        assert server_svc.stop("A")
    else:
        ar.set_enabled("A", False)
    time.sleep(1.4)
    assert not server_svc.is_instance_running("A")
    assert "restarting" not in env.types()
    assert env.types()[-1] == "restart_cancelled"
    st = env.state("A")
    assert st["crashed"] and st["cancelled"] and not st["restart_pending"]


def test_manual_start_takes_over(env, monkeypatch):
    monkeypatch.setattr(ar, "BACKOFF_SECONDS", (1.0,) * 5)
    env.start("A", crasher(), stays_up())
    env.wait(lambda: env.state("A") and env.state("A")["restart_pending"], what="pending")
    lines = env.lines["A"]
    assert server_svc.start("A", on_output=lines.append) is not None
    env.wait_ready("A", 2)
    time.sleep(1.4)
    assert env.lines["A"].count("ready") == 2  # no second start from the timer
    assert "restarting" not in env.types()
    assert env.state("A") is None  # series reset


def test_refused_second_start_keeps_the_crash_count(env):
    """A start refused because the server already runs is not a takeover: it
    must not reset the crash series (or a crash loop would never give up)."""
    env.start("A", crasher(), stays_up())
    env.wait_ready("A", 2)
    env.wait(lambda: env.state("A") and env.state("A")["attempt"] == 1, what="restarted")
    assert server_svc.start("A", on_output=env.lines["A"].append) is None
    st = env.state("A")
    assert st["attempt"] == 1 and st["last_exit_code"] == 3


def test_stop_while_the_restart_is_starting_is_not_a_failed_restart(env, monkeypatch):
    """Stop pressed while the restart is still on its way up (here: inside the
    staged-update copy, before the JVM is launched) ends the series quietly."""
    entered = threading.Event()
    release = threading.Event()
    calls = []
    real_apply = server_svc._apply_staged_update

    def slow_apply(inst, on_output=None):
        calls.append(inst)
        if len(calls) == 2:  # the auto-restart's launch
            entered.set()
            assert release.wait(10)
        return real_apply(inst, on_output)

    monkeypatch.setattr(server_svc, "_apply_staged_update", slow_apply)
    env.start("A", crasher(), stays_up())
    assert entered.wait(10), env.events
    results = []
    t = threading.Thread(target=lambda: results.append(server_svc.stop("A", timeout=5)))
    t.start()
    env.wait(lambda: "A" in server_svc._stop_requested, what="stop requested")
    release.set()
    t.join(20)
    assert not t.is_alive() and results == [True]
    env.wait(lambda: not server_svc.is_instance_running("A"), what="start cancelled")
    time.sleep(0.4)
    assert "gave_up" not in env.types()
    assert env.lines["A"].count("ready") == 1
    assert env.state("A") is None  # series ended: nothing to show


def test_restart_beaten_by_a_manual_start_does_not_give_up(env):
    """The restart's start() is refused because a manual start reserved the
    instance first: that start owns it, so no "gave up"."""
    lines = []

    def manual_first(name, on_output, on_done):
        assert server_svc.start(name, on_output=lines.append) is not None
        return (
            server_svc.start(name, on_output=on_output, on_done=on_done, auto_restart=True)
            is not None
        )

    ar.set_starter(manual_first)
    env.start("A", crasher(), stays_up())
    env.wait(lambda: lines.count("ready") >= 1, what="manual start")
    time.sleep(0.3)
    assert "gave_up" not in env.types()
    assert env.state("A") is None  # the manual start took over: nothing to show
    assert server_svc.is_instance_running("A")


@pytest.mark.parametrize("busy", ["updating", "stopping_elsewhere"])
def test_restart_waits_while_busy(env, monkeypatch, busy):
    env.start("A", crasher(), stays_up())
    env.wait(lambda: "crashed" in env.types(), what="crash")
    if busy == "updating":
        updater._set_update_in_progress("A")
    else:
        monkeypatch.setattr(server_svc, "get_servers_stopping_elsewhere", lambda: {"A": 4242})
    env.wait(lambda: env.state("A")["postponed_reason"] == busy, what="postponed")
    time.sleep(0.4)
    assert not server_svc.is_instance_running("A")
    if busy == "updating":
        updater._set_update_in_progress(None)
    else:
        monkeypatch.setattr(server_svc, "get_servers_stopping_elsewhere", lambda: {})
    env.wait(lambda: server_svc.is_instance_running("A"), what="restart after busy")
    assert env.state("A")["attempt"] == 1  # waiting did not use up attempts


def test_restore_cancels_pending_restart(env, monkeypatch):
    import services.backup as bk

    monkeypatch.setattr(ar, "BACKOFF_SECONDS", (1.0,) * 5)
    env.start("A", crasher(), stays_up())
    settings.set_active_instance("A")
    env.wait(lambda: env.state("A") and env.state("A")["restart_pending"], what="pending")
    backup = env.root / "A" / "backups" / "b1"
    (backup / "Server").mkdir(parents=True)
    (backup / "Server" / "HytaleServer.jar").write_bytes(b"jar")
    monkeypatch.setattr(bk, "create_backup", lambda **kw: None)
    bk.restore_backup(bk.BackupEntry(str(backup)))
    time.sleep(1.4)
    assert not server_svc.is_instance_running("A")
    assert env.types()[-1] == "restart_cancelled"


@pytest.mark.parametrize("delete_files", [True, False])
def test_delete_cancels_pending_restart(env, monkeypatch, delete_files):
    from services import instances as inst_svc

    monkeypatch.setattr(ar, "BACKOFF_SECONDS", (1.0,) * 5)
    env.start("A", crasher(), stays_up())
    env.wait(lambda: env.state("A") and env.state("A")["restart_pending"], what="pending")
    inst_svc.delete_instance("A", delete_files=delete_files)  # False: hide only
    time.sleep(1.4)
    assert (env.root / "A").exists() is not delete_files
    assert "restarting" not in env.types()
    assert not server_svc.is_instance_running("A")


def test_shutdown_cancels_and_blocks_restarts(env, monkeypatch):
    monkeypatch.setattr(ar, "BACKOFF_SECONDS", (0.5,) * 5)
    env.start("A", crasher(), stays_up())
    env.wait(lambda: env.state("A") and env.state("A")["restart_pending"], what="pending")
    ar.shutdown()
    time.sleep(0.9)
    assert not server_svc.is_instance_running("A")
    assert "restarting" not in env.types()


def test_restart_that_cannot_start_gives_up(env, monkeypatch):
    env.start("A", crasher())
    env.wait(lambda: "crashed" in env.types(), what="crash")
    monkeypatch.setattr(server_svc, "_build_java_cmd", lambda *a, **k: None)
    env.wait(lambda: "gave_up" in env.types(), what="give up")
    st = env.state("A")
    assert st["gave_up"] and "could not" in st["message"]
    assert not server_svc.is_instance_running("A")


def test_status_endpoint_includes_auto_restart(env, monkeypatch):
    from api import server as server_api

    monkeypatch.setattr(ar, "BACKOFF_SECONDS", (5.0,) * 5)
    monkeypatch.setattr(server_svc, "get_players", lambda: None)
    env.start("A", crasher(), stays_up())
    env.wait(lambda: env.state("A") and env.state("A")["restart_pending"], what="pending")
    body = server_api.status()
    st = body["auto_restart"]["A"]
    for key in ("crashed", "restart_at", "attempt", "max_attempts", "last_exit_code", "log_tail"):
        assert key in st
    assert st["crashed"] and st["last_exit_code"] == 3 and st["max_attempts"] == 5
    assert server_api.cancel_auto_restart({"instance": "A"}) == {"ok": True, "cancelled": True}


def test_api_toggle_validates(env):
    from api import server as server_api

    assert server_api.set_auto_restart({"instance": "A", "enabled": "no"}).status_code == 400
    assert server_api.set_auto_restart({"instance": "../x", "enabled": False}).status_code == 400
    assert server_api.set_auto_restart({"instance": "A", "enabled": False})["enabled"] is False
    assert settings.get_instance_server_settings_for("A")["auto_restart"] is False
    assert ar.is_enabled("B") is True  # default on


def test_event_bus_replays_missed_events():
    loop = asyncio.new_event_loop()
    try:
        first = ar.publish("crashed", {"instance": "X"})
        second = ar.publish("restarting", {"instance": "X"})
        queue, backlog = ar.subscribe(loop, last_event_id=first)
        assert [e[0] for e in backlog] == [second]
        third = ar.publish("gave_up", {"instance": "X"})
        loop.run_until_complete(asyncio.sleep(0))
        assert queue.get_nowait()[0] == third
        ar.unsubscribe(queue)
        ar.publish("restart_cancelled", {"instance": "X"})
        loop.run_until_complete(asyncio.sleep(0))
        assert queue.empty()
        _, none = ar.subscribe(loop, last_event_id=None)
        assert none == []
    finally:
        loop.close()


@pytest.mark.parametrize("delay", [0.0, 0.03, 0.08, 0.15])
def test_stop_racing_the_restart_always_wins(env, monkeypatch, delay):
    """Stop pressed right around the moment the restart fires: whichever way the
    race goes (pending, firing, starting), stop() finishes (no lock-order
    deadlock) and nothing is running or restarts afterwards."""
    monkeypatch.setattr(ar, "BACKOFF_SECONDS", (0.1,) * 5)
    env.start("A", crasher(), stays_up())
    env.wait(lambda: "crashed" in env.types(), what="crash")
    time.sleep(delay)
    results = []
    t = threading.Thread(target=lambda: results.append(server_svc.stop("A", timeout=5)))
    t.start()
    t.join(20)
    assert not t.is_alive() and results == [True]
    time.sleep(0.5)
    assert not server_svc.is_instance_running("A")
    assert "gave_up" not in env.types()
