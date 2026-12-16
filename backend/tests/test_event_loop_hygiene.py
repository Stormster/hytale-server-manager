"""Blocking work must not run on the event loop, and SSE streams must bind
to the running loop. Each blocking call is wrapped to record whether an
event loop was running in its thread when it ran."""

import asyncio
import pathlib

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import api.addon_routes as addon_routes
import api.auth as auth_api
import api.info as info_api
import api.mods as mods_api
import api.server as server_api
import api.updater as updater_api
import services.settings as settings
import services.updater as updater_svc


def _on_event_loop() -> bool:
    try:
        asyncio.get_running_loop()
        return True
    except RuntimeError:
        return False


@pytest.fixture
def root_env(monkeypatch, tmp_path):
    settings_dir = tmp_path / "appdata" / "HytaleServerManager"
    settings_dir.mkdir(parents=True)
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)
    root = tmp_path / "servers"
    (root / "Alpha" / "Server" / "mods").mkdir(parents=True)
    settings.set_root_dir(str(root))
    settings.set_active_instance("Alpha")
    return root


def _app(*routers_with_prefix):
    app = FastAPI()
    for router, prefix in routers_with_prefix:
        app.include_router(router, prefix=prefix)
    return app


# -- /api/server/start ---------------------------------------------------------


@pytest.fixture
def fake_start(monkeypatch, root_env):
    calls = []
    running: set[str] = set()

    def start(instance_name=None, on_output=None, on_done=None):
        calls.append({"inst": instance_name, "on_loop": _on_event_loop()})
        running.add(instance_name)
        return object()  # stands in for the worker thread

    def preflight_running(name):
        calls.append({"preflight_on_loop": _on_event_loop()})
        return name in running

    monkeypatch.setattr(server_api.server_svc, "start", start)
    monkeypatch.setattr(server_api.server_svc, "is_instance_running", preflight_running)
    monkeypatch.setattr(updater_svc, "get_update_in_progress", lambda: False)
    # A fresh console per test, and a fresh lock bound to this test's loop.
    monkeypatch.setattr(server_api, "_consoles", {})
    monkeypatch.setattr(server_api, "_start_lock", asyncio.Lock())
    return calls, running


def test_start_runs_blocking_work_off_the_loop(fake_start):
    calls, _ = fake_start
    client = TestClient(_app((server_api.router, "/api/server")))

    r = client.post("/api/server/start", json={"instance": "Alpha"})

    assert r.status_code == 200, r.text
    assert {"preflight_on_loop": False} in calls
    starts = [c for c in calls if "inst" in c]
    assert starts == [{"inst": "Alpha", "on_loop": False}]
    # The console still points at the server's loop for thread-safe pushes.
    assert server_api._consoles["Alpha"]._loop is not None


def test_concurrent_starts_still_get_already_running(fake_start):
    calls, _ = fake_start
    app = _app((server_api.router, "/api/server"))

    async def run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://t") as c:
            return await asyncio.gather(
                c.post("/api/server/start", json={"instance": "Alpha"}),
                c.post("/api/server/start", json={"instance": "Alpha"}),
            )

    r1, r2 = asyncio.run(run())

    assert sorted([r1.status_code, r2.status_code]) == [200, 409]
    assert len([c for c in calls if "inst" in c]) == 1


# -- uploads -------------------------------------------------------------------


def test_mod_upload_copies_off_the_loop(monkeypatch, root_env):
    monkeypatch.setattr(mods_api.server_svc, "is_instance_running", lambda name: False)
    seen = []
    real_copy = mods_api.shutil.copyfileobj

    def copy(src, dst, *a, **k):
        seen.append(_on_event_loop())
        return real_copy(src, dst, *a, **k)

    monkeypatch.setattr(mods_api.shutil, "copyfileobj", copy)
    client = TestClient(_app((mods_api.router, "/api/mods")))

    r = client.post(
        "/api/mods/upload",
        files=[("files", ("cool-mod.jar", b"PK\x03\x04jar", "application/java-archive"))],
    )

    assert r.status_code == 200, r.text
    assert r.json()["uploaded"] == ["cool-mod.jar"]
    assert seen == [False]
    assert (
        root_env / "Alpha" / "Server" / "mods" / "cool-mod.jar"
    ).read_bytes() == b"PK\x03\x04jar"


def test_addon_install_writes_off_the_loop(monkeypatch, tmp_path):
    addons = tmp_path / "addons"
    monkeypatch.setattr(addon_routes, "get_addons_dir", lambda: addons)
    monkeypatch.setattr(addon_routes, "_invalidate_addon_info_snapshot", lambda: None)
    seen = []
    real_write = pathlib.Path.write_bytes

    def write_bytes(self, data):
        seen.append(_on_event_loop())
        return real_write(self, data)

    monkeypatch.setattr(pathlib.Path, "write_bytes", write_bytes)
    client = TestClient(_app((addon_routes.router, "")))

    r = client.post(
        "/api/addon/install",
        files={"file": ("experimental_addon-1.0-py3-none-any.whl", b"wheel", "application/zip")},
    )

    assert r.status_code == 200, r.text
    assert seen == [False]
    assert (addons / addon_routes.ADDON_FILENAME).read_bytes() == b"wheel"


# -- SSE streams bind to the running loop ---------------------------------------


def _sse_events(text: str) -> list[str]:
    return [line[len("event: ") :] for line in text.splitlines() if line.startswith("event: ")]


def test_auth_refresh_stream_delivers_events(monkeypatch):
    def refresh_auth(on_output, on_done):
        on_output("hello")
        on_done(0)

    monkeypatch.setattr(auth_api.auth_svc, "refresh_auth", refresh_auth)
    client = TestClient(_app((auth_api.router, "/api/auth")))
    r = client.post("/api/auth/refresh")
    assert _sse_events(r.text) == ["output", "done"]


def test_fetch_downloader_stream_delivers_events(monkeypatch):
    def fetch_downloader(on_status, on_done):
        on_status("downloading")
        on_done(True, "ok")

    monkeypatch.setattr(info_api.dl, "fetch_downloader", fetch_downloader)
    client = TestClient(_app((info_api.router, "/api")))
    r = client.post("/api/info/fetch-downloader")
    assert _sse_events(r.text) == ["status", "done"]


def test_updater_streams_deliver_events(monkeypatch):
    def perform_update(patchline, on_status, on_progress, on_done, **kw):
        on_progress(50.0, "half")
        on_done(True, "done")

    def perform_update_all(on_status, on_progress, on_done, **kw):
        on_status("all")
        on_done(True, "done")

    monkeypatch.setattr(updater_api.updater, "perform_update", perform_update)
    monkeypatch.setattr(updater_api.updater, "perform_update_all", perform_update_all)
    client = TestClient(_app((updater_api.router, "/api/updater")))

    r = client.post("/api/updater/update", json={})
    assert _sse_events(r.text) == ["status", "progress", "done"]
    r = client.post("/api/updater/update-all", json={})
    assert _sse_events(r.text) == ["status", "done"]
