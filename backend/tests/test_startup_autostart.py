"""Startup autostart ("Start when the manager opens"): only flagged servers,
only on the first boot of the app process, never past a guard."""

import asyncio
import importlib

import pytest


@pytest.fixture
def settings_mod(monkeypatch, tmp_path):
    """Isolated settings.json with a root folder holding three instances."""
    settings_dir = tmp_path / "data"
    settings_dir.mkdir()
    import services.settings as mod

    importlib.reload(mod)
    monkeypatch.setattr(mod, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(mod, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(mod, "_cache", None)
    monkeypatch.setattr(mod, "_migrated", False)
    root = tmp_path / "servers"
    for name in ("Alpha", "Beta", "Gamma"):
        (root / name / "Server").mkdir(parents=True)
        (root / name / "Server" / "HytaleServer.jar").write_bytes(b"jar")
    mod.set_root_dir(str(root))
    return mod


@pytest.fixture
def autorestart_clean(monkeypatch):
    from services import autorestart as ar

    # conftest blocks crash restarts by faking a shutdown; autostart must see a live manager.
    monkeypatch.setattr(ar, "_shutting_down", False)
    monkeypatch.setattr(ar, "_states", {})
    monkeypatch.setattr(ar, "_holds", {})
    monkeypatch.setattr(ar, "_global_hold_stamp", 0)
    return ar


class Recorder:
    def __init__(self, refuse=None):
        self.started: list[tuple[str, str]] = []
        self.notes: list[tuple[str, str]] = []
        self.sleeps: list[float] = []
        self.refuse = refuse or {}

    async def start_one(self, name, line, guard):
        reason = guard()
        if reason is not None:
            return reason
        self.started.append((name, line))
        return self.refuse.get(name)

    def note(self, name, line):
        self.notes.append((name, line))

    async def sleep(self, seconds):
        self.sleeps.append(seconds)


def _run(rec, **kw):
    from services import startup_autostart

    return asyncio.run(startup_autostart.run(rec.start_one, rec.note, sleep=rec.sleep, **kw))


# -- first boot only ---------------------------------------------------------


def test_claim_first_boot_only_once_and_removes_the_flag():
    from services.startup_autostart import ENV_FLAG, claim_first_boot

    env = {ENV_FLAG: "1", "OTHER": "x"}
    assert claim_first_boot(env) is True
    assert ENV_FLAG not in env  # children and later lifespans never see it
    assert claim_first_boot(env) is False
    assert env == {"OTHER": "x"}


@pytest.mark.parametrize("value", [None, "", "0", "true", "yes"])
def test_claim_first_boot_needs_exactly_1(value):
    from services.startup_autostart import ENV_FLAG, claim_first_boot

    env = {} if value is None else {ENV_FLAG: value}
    assert claim_first_boot(env) is False


def _lifespan_runs(monkeypatch, env_value):
    """Run the real app lifespan and count autostart runs."""
    import main
    from api import server as server_api

    calls = []

    async def fake_run():
        calls.append(1)
        return {}

    monkeypatch.setattr(server_api, "run_startup_autostart", fake_run)
    from services import backup_schedule, metrics
    from services import server as server_svc

    monkeypatch.setattr(server_svc, "reconcile_orphaned_servers", lambda: None)
    monkeypatch.setattr(server_svc, "stop_all", lambda *a, **k: True)
    monkeypatch.setattr(backup_schedule, "start_scheduler", lambda: None)
    monkeypatch.setattr(backup_schedule, "stop_scheduler", lambda: None)
    monkeypatch.setattr(metrics, "start_sampler", lambda: None)
    monkeypatch.setattr(metrics, "stop_sampler", lambda: None)
    if env_value is None:
        monkeypatch.delenv("HSM_AUTOSTART_SERVERS", raising=False)
    else:
        monkeypatch.setenv("HSM_AUTOSTART_SERVERS", env_value)

    app = main.create_app()

    async def cycle():
        async with app.router.lifespan_context(app):
            await asyncio.sleep(0)  # let the task start

    asyncio.run(cycle())  # first boot of this process
    asyncio.run(cycle())  # a second lifespan in the same process (uvicorn restart)
    return calls


def test_lifespan_autostarts_once_on_first_boot(monkeypatch):
    assert _lifespan_runs(monkeypatch, "1") == [1]


def test_lifespan_does_nothing_on_a_respawn(monkeypatch):
    # The shell sets no flag on a respawn after a sidecar crash.
    assert _lifespan_runs(monkeypatch, None) == []


# -- which servers -----------------------------------------------------------


def test_starts_only_flagged_servers_in_order_and_staggered(settings_mod, autorestart_clean):
    settings_mod.set_instance_order(["Gamma", "Alpha", "Beta"])
    settings_mod.set_instance_server_settings("Alpha", {"start_on_launch": True})
    settings_mod.set_instance_server_settings("Beta", {"start_on_launch": False})
    settings_mod.set_instance_server_settings("Gamma", {"start_on_launch": True})
    # Settings of a deleted instance must not start anything.
    settings_mod.set_instance_server_settings("Gone", {"start_on_launch": True})

    rec = Recorder()
    results = _run(rec, initial_delay=3, stagger=5)

    from services.startup_autostart import STARTED_LINE

    assert rec.started == [("Gamma", STARTED_LINE), ("Alpha", STARTED_LINE)]
    assert results == {"Gamma": "started", "Alpha": "started"}
    assert rec.sleeps == [3, 5]  # initial delay, then one stagger between two starts


def test_start_on_launch_setting_only_stores_booleans(settings_mod):
    settings_mod.set_instance_server_settings("Alpha", {"start_on_launch": True})
    assert settings_mod.get_instance_server_settings_for("Alpha")["start_on_launch"] is True
    settings_mod.set_instance_server_settings("Alpha", {"start_on_launch": "yes"})
    assert "start_on_launch" not in settings_mod.get_instance_server_settings_for("Alpha")
    settings_mod.set_instance_server_settings("Alpha", {"ram_max_gb": 8})
    assert "start_on_launch" not in settings_mod.get_instance_server_settings_for("Alpha")


def test_nothing_flagged_starts_nothing(settings_mod, autorestart_clean):
    rec = Recorder()
    assert _run(rec) == {}
    assert rec.started == []


# -- guards ------------------------------------------------------------------


def test_skips_servers_stopped_after_the_manager_opened(settings_mod, autorestart_clean):
    ar = autorestart_clean
    rec = Recorder()

    async def sleep_then_stop_all(seconds):
        rec.sleeps.append(seconds)
        ar.hold_all("stopped")  # Stop all (e.g. from the tray) during the delay

    rec.sleep = sleep_then_stop_all
    results = _run(rec, names=["Alpha", "Beta"])
    assert rec.started == []
    assert all(v.startswith("skipped:") for v in results.values())
    assert [n for n, _ in rec.notes] == ["Alpha", "Beta"]


def test_skips_one_server_held_by_a_restore(settings_mod, autorestart_clean):
    ar = autorestart_clean
    rec = Recorder()

    async def sleep_then_hold(seconds):
        rec.sleeps.append(seconds)
        if len(rec.sleeps) == 1:
            ar.hold("Alpha", "restore")

    rec.sleep = sleep_then_hold
    results = _run(rec, names=["Alpha", "Beta"])
    assert [n for n, _ in rec.started] == ["Beta"]
    assert results["Alpha"].startswith("skipped:")


def test_hold_from_before_the_run_does_not_block(settings_mod, autorestart_clean):
    # Only holds taken after the manager opened count (none exist on a real first boot).
    autorestart_clean.hold("Alpha", "stopped")
    rec = Recorder()
    _run(rec, names=["Alpha"])
    assert [n for n, _ in rec.started] == ["Alpha"]


def test_skips_everything_while_shutting_down(settings_mod, autorestart_clean, monkeypatch):
    monkeypatch.setattr(autorestart_clean, "_shutting_down", True)
    rec = Recorder()
    results = _run(rec, names=["Alpha"])
    assert rec.started == []
    assert results["Alpha"] == "skipped: the manager is shutting down"


def test_skips_servers_that_are_not_installed(settings_mod, autorestart_clean, tmp_path):
    (tmp_path / "servers" / "Beta" / "Server" / "HytaleServer.jar").unlink()
    rec = Recorder()
    results = _run(rec, names=["Alpha", "Beta"])
    assert [n for n, _ in rec.started] == ["Alpha"]
    assert results["Beta"] == "skipped: the server is not installed"


def test_refused_start_is_reported_and_not_retried(settings_mod, autorestart_clean):
    rec = Recorder(refuse={"Alpha": "Java not found"})
    results = _run(rec, names=["Alpha", "Beta"])
    assert [n for n, _ in rec.started] == ["Alpha", "Beta"]
    assert results == {"Alpha": "failed: Java not found", "Beta": "started"}
    assert rec.notes == [("Alpha", "[Manager] Not started automatically: Java not found")]


def test_a_starter_exception_does_not_stop_the_others(settings_mod, autorestart_clean):
    rec = Recorder()

    async def boom(name, line, guard):
        rec.started.append((name, line))
        if name == "Alpha":
            raise RuntimeError("port assignment failed")
        return None

    rec.start_one = boom
    results = _run(rec, names=["Alpha", "Beta"])
    assert results == {"Alpha": "failed: port assignment failed", "Beta": "started"}


# -- through the real start path (api/server.py) -------------------------------


@pytest.fixture
def real_start_path(settings_mod, autorestart_clean, monkeypatch):
    """api/server's autostart starter with services/server.start faked."""
    from api import server as server_api
    from services import server as server_svc
    from services import updater as updater_svc

    started = []

    def fake_start(instance_name=None, on_output=None, on_done=None, auto_restart=False):
        started.append(instance_name)
        return object()

    monkeypatch.setattr(server_svc, "start", fake_start)
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: False)
    monkeypatch.setattr(server_svc, "get_instance_operation", lambda name: None)
    monkeypatch.setattr(server_svc, "is_stopping_elsewhere", lambda name: False)
    monkeypatch.setattr(updater_svc, "get_update_in_progress", lambda: None)
    monkeypatch.setattr(server_api, "_consoles", {})
    return server_api, server_svc, updater_svc, started


def _run_real(server_api, names):
    from services import startup_autostart

    async def no_sleep(_s):
        return None

    return asyncio.run(
        startup_autostart.run(
            server_api._autostart_one, server_api._autostart_note, names=names, sleep=no_sleep
        )
    )


def test_real_path_starts_and_logs_why(real_start_path):
    server_api, _svc, _upd, started = real_start_path
    results = _run_real(server_api, ["Alpha"])
    assert results == {"Alpha": "started"}
    assert started == ["Alpha"]
    from services.startup_autostart import STARTED_LINE

    assert list(server_api._consoles["Alpha"].buffer) == [STARTED_LINE]


def test_real_path_never_starts_a_server_stopping_elsewhere(real_start_path, monkeypatch):
    server_api, server_svc, _upd, started = real_start_path
    monkeypatch.setattr(server_svc, "is_stopping_elsewhere", lambda name: name == "Alpha")
    results = _run_real(server_api, ["Alpha", "Beta"])
    assert started == ["Beta"]
    assert results["Alpha"] == f"failed: {server_svc.STOPPING_ELSEWHERE_MESSAGE}"
    assert any("Not started automatically" in line for line in server_api._consoles["Alpha"].buffer)


def test_real_path_refuses_during_an_update(real_start_path, monkeypatch):
    server_api, _svc, updater_svc, started = real_start_path
    monkeypatch.setattr(updater_svc, "get_update_in_progress", lambda: "Alpha")
    results = _run_real(server_api, ["Alpha", "Beta"])
    assert started == []
    assert all(
        v.startswith("failed: Cannot start server while an update") for v in results.values()
    )


def test_real_path_refuses_a_running_or_busy_instance(real_start_path, monkeypatch):
    server_api, server_svc, _upd, started = real_start_path
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: name == "Alpha")
    monkeypatch.setattr(
        server_svc, "get_instance_operation", lambda name: "restore" if name == "Beta" else None
    )
    results = _run_real(server_api, ["Alpha", "Beta", "Gamma"])
    assert started == ["Gamma"]
    assert results["Alpha"] == "failed: That instance is already running"
    assert results["Beta"].startswith("failed:")


def test_real_path_reports_a_failed_launch(real_start_path, monkeypatch):
    server_api, server_svc, _upd, started = real_start_path
    monkeypatch.setattr(server_svc, "start", lambda **kw: None)  # e.g. no Java
    results = _run_real(server_api, ["Alpha"])
    assert results == {"Alpha": "failed: Failed to start server"}


def test_start_route_unchanged(real_start_path):
    """The Start button still answers as before."""
    server_api, _svc, _upd, started = real_start_path
    ok = asyncio.run(server_api.start({"instance": "Alpha"}))
    assert ok == {"ok": True}
    assert started == ["Alpha"]
    assert list(server_api._consoles["Alpha"].buffer) == []  # no autostart note


def test_app_flags_defaults_and_validation(settings_mod):
    assert settings_mod.get_app_flags() == {
        "close_to_tray": True,
        "desktop_notifications": True,
        "tray_hint_shown": False,
    }
    settings_mod.set_app_flags(
        {"close_to_tray": False, "tray_hint_shown": True, "bogus": True, "desktop_notifications": 1}
    )
    flags = settings_mod.get_app_flags()
    assert flags == {"close_to_tray": False, "desktop_notifications": True, "tray_hint_shown": True}
    assert "bogus" not in settings_mod.get_all()


def test_settings_api_returns_effective_flags(settings_mod):
    from api import settings_routes

    data = settings_routes.get_settings()
    assert data["close_to_tray"] is True and data["desktop_notifications"] is True
    out = settings_routes.update_settings(
        settings_routes.UpdateSettingsRequest(close_to_tray=False, tray_hint_shown=True)
    )
    assert out["close_to_tray"] is False and out["tray_hint_shown"] is True
    assert settings_routes.get_settings()["close_to_tray"] is False


def _preflight_then(server_api, monkeypatch, action):
    """Run `action` while a start is past the pre-check, inside its preflight."""
    real = server_api._start_preflight

    def preflight(requested):
        action()
        return real(requested)

    monkeypatch.setattr(server_api, "_start_preflight", preflight)


def test_stop_all_during_a_start_still_prevents_it(real_start_path, monkeypatch):
    server_api, _svc, _upd, started = real_start_path
    from services import autorestart

    _preflight_then(server_api, monkeypatch, lambda: autorestart.hold_all("stopped"))
    results = _run_real(server_api, ["Alpha"])
    assert started == []
    assert results["Alpha"].startswith("failed: it was stopped")


def test_shutdown_during_a_start_still_prevents_it(real_start_path, monkeypatch):
    server_api, _svc, _upd, started = real_start_path
    from services import autorestart

    _preflight_then(
        server_api, monkeypatch, lambda: monkeypatch.setattr(autorestart, "_shutting_down", True)
    )
    results = _run_real(server_api, ["Alpha"])
    assert started == []
    assert results["Alpha"] == "failed: the manager is shutting down"
