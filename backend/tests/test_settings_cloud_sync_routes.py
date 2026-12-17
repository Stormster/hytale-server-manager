"""The cloud-sync fields reach the frontend on the exact paths it calls."""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import api.settings_routes as settings_routes
import services.settings as settings


@pytest.fixture
def client(monkeypatch, tmp_path):
    settings_dir = tmp_path / "appdata" / "HytaleServerManager"
    settings_dir.mkdir(parents=True)
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)
    app = FastAPI()
    app.include_router(settings_routes.router, prefix="/api")
    return TestClient(app)


def test_settings_reports_cloud_sync_provider(client, monkeypatch, tmp_path):
    synced = tmp_path / "Dropbox" / "servers"
    synced.mkdir(parents=True)
    settings.set_root_dir(str(synced))
    body = client.get("/api/settings").json()
    assert body["root_dir_cloud_sync"] == "Dropbox"


def test_settings_cloud_sync_null_for_plain_folder(client, tmp_path):
    plain = tmp_path / "servers"
    plain.mkdir()
    settings.set_root_dir(str(plain))
    assert client.get("/api/settings").json()["root_dir_cloud_sync"] is None


def test_check_root_endpoint(client, tmp_path):
    r = client.get("/api/settings/check-root", params={"path": str(tmp_path / "Dropbox" / "x")})
    assert r.status_code == 200
    assert r.json() == {"cloud_sync": "Dropbox"}
    r = client.get("/api/settings/check-root", params={"path": str(tmp_path / "plain")})
    assert r.json() == {"cloud_sync": None}
    assert client.get("/api/settings/check-root", params={"path": " "}).json() == {
        "cloud_sync": None
    }


def test_check_root_rejects_nul_byte(client):
    r = client.get("/api/settings/check-root", params={"path": "C:/x\x00y"})
    assert r.status_code == 400
