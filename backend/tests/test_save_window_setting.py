"""The per-server "Save window" (stop_timeout_seconds) set through PUT /api/settings."""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import api.settings_routes as settings_routes
import services.server as server_svc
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


def _put(client, value, **extra):
    return client.put(
        "/api/settings",
        json={
            "instance_name": "Alpha",
            "instance_server_settings": {"stop_timeout_seconds": value, **extra},
        },
    )


def test_default_when_unset(client):
    assert server_svc.get_stop_timeout("Alpha") == server_svc.DEFAULT_STOP_TIMEOUT_SECONDS == 90.0


def test_set_is_stored_and_used_by_stop(client):
    assert _put(client, 120).status_code == 200
    stored = client.get("/api/settings").json()["instance_server_settings"]["Alpha"]
    assert stored["stop_timeout_seconds"] == 120
    assert server_svc.get_stop_timeout("Alpha") == 120.0
    assert server_svc.get_stop_timeout("Other") == 90.0


@pytest.mark.parametrize("value", [10, 600, "45", " 90 ", 120.0])
def test_range_edges_and_numeric_strings_accepted(client, value):
    assert _put(client, value).status_code == 200
    assert server_svc.get_stop_timeout("Alpha") == float(value)


@pytest.mark.parametrize(
    "value",
    [
        9,
        0,
        -5,
        601,
        100000,
        10**400,
        90.5,
        "90.5",
        "1e2",
        "+90",
        "\uff11\uff12\uff10",
        "abc",
        True,
        [1],
        {"a": 1},
    ],
)
def test_out_of_range_or_invalid_is_400_and_changes_nothing(client, value):
    assert _put(client, 120).status_code == 200
    r = _put(client, value, ram_max_gb=16)
    assert r.status_code == 400
    assert "stop_timeout_seconds" in r.json()["detail"]
    s = settings.get_instance_server_settings_for("Alpha")
    assert s["stop_timeout_seconds"] == 120
    assert s.get("ram_max_gb") is None


@pytest.mark.parametrize("reset", [None, ""])
def test_null_resets_to_default(client, reset):
    _put(client, 200)
    assert _put(client, reset).status_code == 200
    assert server_svc.get_stop_timeout("Alpha") == 90.0


def test_saving_other_fields_keeps_it(client):
    _put(client, 150)
    r = client.put(
        "/api/settings",
        json={"instance_name": "Alpha", "instance_server_settings": {"ram_max_gb": 6}},
    )
    assert r.status_code == 200
    assert server_svc.get_stop_timeout("Alpha") == 150.0


def test_clamp_survives_huge_numbers():
    assert settings.clamp_stop_timeout(10**400) is None
