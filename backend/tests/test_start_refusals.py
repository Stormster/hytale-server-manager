"""POST /api/server/start still reports real refusals (the start path was sped up, not loosened)."""

import json

from api import server as api_server
from services import server as server_svc
from services import updater as updater_svc


def _refusal(monkeypatch, instance="Alpha"):
    inst, error = api_server._start_preflight(instance)
    assert inst is None
    assert error is not None
    return error.status_code, json.loads(bytes(error.body))["error"]


def test_refuses_while_an_update_runs(monkeypatch):
    monkeypatch.setattr(updater_svc, "get_update_in_progress", lambda: True)
    code, msg = _refusal(monkeypatch)
    assert code == 409
    assert "update is in progress" in msg


def test_refuses_an_already_running_instance(monkeypatch):
    monkeypatch.setattr(updater_svc, "get_update_in_progress", lambda: False)
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: True)
    code, msg = _refusal(monkeypatch)
    assert code == 409
    assert "already running" in msg


def test_refuses_while_a_backup_holds_the_files(monkeypatch):
    monkeypatch.setattr(updater_svc, "get_update_in_progress", lambda: False)
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: False)
    monkeypatch.setattr(server_svc, "get_instance_operation", lambda name: "backup")
    code, _ = _refusal(monkeypatch)
    assert code == 409


def test_refuses_while_an_old_backend_still_stops_it(monkeypatch):
    monkeypatch.setattr(updater_svc, "get_update_in_progress", lambda: False)
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: False)
    monkeypatch.setattr(server_svc, "get_instance_operation", lambda name: None)
    monkeypatch.setattr(server_svc, "is_stopping_elsewhere", lambda name: True)
    code, msg = _refusal(monkeypatch)
    assert code == 409
    assert msg == server_svc.STOPPING_ELSEWHERE_MESSAGE


def test_accepts_a_free_instance(monkeypatch):
    monkeypatch.setattr(updater_svc, "get_update_in_progress", lambda: False)
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: False)
    monkeypatch.setattr(server_svc, "get_instance_operation", lambda name: None)
    monkeypatch.setattr(server_svc, "is_stopping_elsewhere", lambda name: False)
    assert api_server._start_preflight("Alpha") == ("Alpha", None)
