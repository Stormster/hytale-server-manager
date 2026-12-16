"""Route-level tests for /api/config: latest-log must not be shadowed by the
/{filename} catch-all, and the catch-all keeps its allowlist."""

import os
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import services.settings as settings
from api.config_files import router as config_router


@pytest.fixture
def server_dir(monkeypatch, tmp_path):
    settings_dir = tmp_path / "appdata" / "HytaleServerManager"
    settings_dir.mkdir(parents=True)
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)

    root = tmp_path / "servers"
    (root / "Alpha" / "Server").mkdir(parents=True)
    settings.set_root_dir(str(root))
    settings.set_active_instance("Alpha")
    return root / "Alpha" / "Server"


@pytest.fixture
def client():
    # Same prefix as main.create_app() so route matching order is realistic.
    app = FastAPI()
    app.include_router(config_router, prefix="/api/config")
    return TestClient(app)


def test_latest_log_returns_newest_log(server_dir, client):
    logs = server_dir / "logs"
    logs.mkdir()
    old = logs / "2026-01-01.log"
    new = logs / "2026-01-02.log"
    old.write_text("old run\n", encoding="utf-8")
    new.write_bytes("new run \xe9\n".encode("utf-8") + b"\xff bad byte\n")
    past = time.time() - 3600
    os.utime(old, (past, past))
    (logs / "notes.txt").write_text("not a log", encoding="utf-8")

    r = client.get("/api/config/latest-log")

    assert r.status_code == 200, r.text
    body = r.json()
    assert body["filename"] == "2026-01-02.log"
    assert body["content"].startswith("new run \xe9\n")
    # Undecodable bytes are replaced rather than failing the request.
    assert "� bad byte" in body["content"]


def test_latest_log_without_logs_dir_is_404(server_dir, client):
    r = client.get("/api/config/latest-log")
    assert r.status_code == 404
    assert r.json() == {"detail": "No logs directory found"}


def test_latest_log_with_empty_logs_dir_is_404(server_dir, client):
    (server_dir / "logs").mkdir()
    r = client.get("/api/config/latest-log")
    assert r.status_code == 404
    assert r.json() == {"detail": "No log files found"}


def test_allowlisted_config_file_is_readable(server_dir, client):
    (server_dir / "whitelist.json").write_text('{"enabled":true,"list":[]}', encoding="utf-8")
    r = client.get("/api/config/whitelist.json")
    assert r.status_code == 200
    assert r.json() == {"content": '{\n  "enabled": true,\n  "list": []\n}'}


def test_allowlisted_config_file_missing_is_404(server_dir, client):
    r = client.get("/api/config/bans.json")
    assert r.status_code == 404


@pytest.mark.parametrize("name", ["secrets.json", "latest-logs", "server.properties"])
def test_non_allowlisted_name_is_rejected(server_dir, client, name):
    (server_dir / name).write_text("{}", encoding="utf-8")
    r = client.get(f"/api/config/{name}")
    assert r.status_code == 400
    assert r.json() == {"detail": f"File not allowed: {name}"}


def test_put_latest_log_is_still_rejected(server_dir, client):
    # Only GET was shadowed; PUT /latest-log must keep hitting the allowlist.
    r = client.put("/api/config/latest-log", json={"content": "{}"})
    assert r.status_code == 400
