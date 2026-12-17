"""Missing-server detection and the forget action (never touches the disk)."""

import sys

import pytest

import services.instances as inst_svc
import services.settings as settings


@pytest.fixture
def root_env(monkeypatch, tmp_path):
    settings_dir = tmp_path / "appdata" / "HytaleServerManager"
    settings_dir.mkdir(parents=True)
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)
    root = tmp_path / "servers"
    root.mkdir()
    settings.set_root_dir(str(root))
    return root


def _snapshot(root):
    return sorted(str(p.relative_to(root)) for p in root.rglob("*"))


def test_missing_detected(root_env):
    (root_env / "Here").mkdir()
    settings.set_instance_order(["Here", "Gone", "Also Gone"])
    out = inst_svc.missing_instances()
    assert out["root_exists"] is True
    assert out["root_dir"] == str(root_env)
    assert out["missing"] == ["Gone", "Also Gone"]


def test_ignored_not_missing(root_env):
    settings.set_instance_order(["Hidden", "Gone"])
    settings.add_ignored_instance("Hidden")
    assert inst_svc.missing_instances()["missing"] == ["Gone"]


def test_ports_only_names_are_not_missing(root_env):
    settings.set_instance_port("Stale", 5520, 5620)
    assert inst_svc.missing_instances()["missing"] == []


def test_root_missing(root_env):
    settings.set_instance_order(["Gone"])
    root_env.rmdir()
    out = inst_svc.missing_instances()
    assert out == {"root_dir": str(root_env), "root_exists": False, "missing": []}


def test_root_unset(root_env):
    s = settings.load()
    s["root_dir"] = ""
    settings._save(s)
    assert inst_svc.missing_instances() == {"root_dir": "", "root_exists": False, "missing": []}


def test_listing_does_not_prune(root_env):
    (root_env / "Here").mkdir()
    settings.set_instance_order(["Here", "Gone"])
    inst_svc.list_instances()
    assert settings.get_instance_order() == ["Here", "Gone"]


def test_forget_removes_name_from_order_only(root_env):
    (root_env / "Here").mkdir()
    settings.set_instance_order(["Here", "Gone"])
    settings.set_instance_port("Gone", 5520, 5620)
    settings.set_instance_server_settings("Gone", {"ram_max_gb": 4})
    settings.set_active_instance("Gone")
    out = inst_svc.forget_missing_instances(["Gone"])
    assert out["missing"] == []
    assert settings.get_instance_order() == ["Here"]
    assert settings.get_active_instance() == ""
    # Per-server data survives, so bringing the folder back restores everything.
    assert "Gone" in settings.get_instance_ports()
    assert "Gone" in settings.get_instance_server_settings()


def test_forget_keeps_active_when_other(root_env):
    (root_env / "Here").mkdir()
    settings.set_instance_order(["Here", "Gone"])
    settings.set_active_instance("Here")
    inst_svc.forget_missing_instances(["Gone"])
    assert settings.get_active_instance() == "Here"


def test_forget_refuses_existing_folder(root_env):
    (root_env / "Live").mkdir()
    settings.set_instance_order(["Live", "Gone"])
    settings.set_instance_port("Live", 5520, 5620)
    out = inst_svc.forget_missing_instances(["Live", "Gone"])
    assert out["missing"] == []
    assert settings.get_instance_order() == ["Live"]
    assert "Live" in settings.get_instance_ports()


def test_folder_appearing_before_forget_is_kept(root_env):
    settings.set_instance_order(["Late", "Gone"])
    assert inst_svc.missing_instances()["missing"] == ["Late", "Gone"]
    (root_env / "Late").mkdir()  # shows up after the list was read
    inst_svc.forget_missing_instances(["Late", "Gone"])
    assert settings.get_instance_order() == ["Late"]


def test_forget_ignores_names_not_in_the_list(root_env):
    settings.set_instance_order(["Gone"])
    inst_svc.forget_missing_instances(["../x", "Never Heard Of It"])
    assert settings.get_instance_order() == ["Gone"]


def test_odd_names_in_order_count_as_missing_and_can_be_forgotten(root_env):
    (root_env / "gone").mkdir()
    odd = ["../x", "C:\\abs", "/abs", "a/b"]
    settings.set_instance_order([*odd, "gone."])
    out = inst_svc.missing_instances()
    for name in odd:
        assert name in out["missing"]
    # "gone." names the folder "gone" on Windows (trailing dots are dropped), not on Linux.
    assert ("gone." in out["missing"]) == (sys.platform != "win32")
    inst_svc.forget_missing_instances(out["missing"])
    assert settings.get_instance_order() == ([] if sys.platform != "win32" else ["gone."])


def test_forget_never_touches_disk(root_env, tmp_path):
    (root_env / "Live").mkdir()
    (root_env / "Live" / "world.dat").write_text("x")
    (root_env / "stray.txt").write_text("y")
    (tmp_path / "outside.txt").write_text("z")
    settings.set_instance_order(["Live", "Gone", "../outside.txt"])
    before = _snapshot(root_env)
    outside_before = _snapshot(tmp_path / "servers") + sorted(p.name for p in tmp_path.iterdir())
    inst_svc.forget_missing_instances(["Live", "Gone", "../outside.txt", "stray.txt"])
    assert settings.get_instance_order() == ["Live"]
    assert _snapshot(root_env) == before
    assert (root_env / "stray.txt").read_text() == "y"
    assert (tmp_path / "outside.txt").read_text() == "z"
    assert outside_before == _snapshot(tmp_path / "servers") + sorted(
        p.name for p in tmp_path.iterdir()
    )


def test_forget_with_root_missing_changes_nothing(root_env):
    settings.set_instance_order(["Gone"])
    root_env.rmdir()
    inst_svc.forget_missing_instances(["Gone"])
    assert settings.get_instance_order() == ["Gone"]


def _auth_client():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.instances import router
    from auth_middleware import BackendAuthMiddleware

    app = FastAPI()
    app.include_router(router, prefix="/api/instances")
    app.add_middleware(BackendAuthMiddleware)
    return TestClient(app)


def test_root_vanishing_before_the_write_changes_nothing(root_env, monkeypatch):
    settings.set_instance_order(["Gone"])
    real = inst_svc.missing_instances
    calls = {"n": 0}

    def scan_then_unplug():
        out = real()
        calls["n"] += 1
        if calls["n"] == 1:
            root_env.rmdir()  # the drive disappears after the scan
        return out

    monkeypatch.setattr(inst_svc, "missing_instances", scan_then_unplug)
    inst_svc.forget_missing_instances(["Gone"])
    assert settings.get_instance_order() == ["Gone"]


def test_new_routes_require_backend_token(root_env):
    from auth_middleware import set_expected_token

    settings.set_instance_order(["Gone"])
    set_expected_token("tok")
    try:
        client = _auth_client()
        assert client.get("/api/instances/missing").status_code in (401, 403)
        r = client.post("/api/instances/missing/forget", json={"names": ["Gone"]})
        assert r.status_code in (401, 403)
        assert settings.get_instance_order() == ["Gone"]
        headers = {"X-Backend-Token": "tok"}
        assert client.get("/api/instances/missing", headers=headers).json()["missing"] == ["Gone"]
        r = client.post("/api/instances/missing/forget", json={"names": ["Gone"]}, headers=headers)
        assert r.status_code == 200 and r.json()["missing"] == []

        # check-root is a new route too.
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        import api.settings_routes as settings_routes
        from auth_middleware import BackendAuthMiddleware

        app = FastAPI()
        app.include_router(settings_routes.router, prefix="/api")
        app.add_middleware(BackendAuthMiddleware)
        c2 = TestClient(app)
        assert c2.get("/api/settings/check-root", params={"path": "x"}).status_code in (401, 403)
        r = c2.get("/api/settings/check-root", params={"path": "x"}, headers=headers)
        assert r.status_code == 200
    finally:
        set_expected_token(None)


def test_reorder_keeps_missing_servers(root_env):
    for n in ("A", "B", "C"):
        (root_env / n).mkdir()
    settings.set_instance_order(["A", "Gone", "B", "C", "Also Gone"])
    inst_svc.reorder_instances(["C", "A", "B"])
    order = settings.get_instance_order()
    assert order[:3] == ["C", "A", "B"]
    assert order[3:] == ["Gone", "Also Gone"]
    assert inst_svc.missing_instances()["missing"] == ["Gone", "Also Gone"]


def test_reorder_adds_no_duplicates(root_env):
    for n in ("A", "B"):
        (root_env / n).mkdir()
    settings.set_instance_order(["A", "Gone", "B"])
    inst_svc.reorder_instances(["B", "A", "B"])
    order = settings.get_instance_order()
    assert order == ["B", "A", "Gone"]
    assert len(order) == len(set(order))


def test_reorder_keeps_present_but_unlisted(root_env):
    for n in ("A", "B", "C"):
        (root_env / n).mkdir()
    settings.set_instance_order(["A", "B", "C"])
    inst_svc.reorder_instances(["C", "B"])
    assert settings.get_instance_order() == ["C", "B", "A"]


def test_reorder_still_rejects_unknown_name(root_env):
    (root_env / "A").mkdir()
    settings.set_instance_order(["A", "Gone"])
    with pytest.raises(ValueError):
        inst_svc.reorder_instances(["Gone"])
    assert settings.get_instance_order() == ["A", "Gone"]


def test_list_reports_has_world(root_env):
    (root_env / "New" / "Server").mkdir(parents=True)
    (root_env / "Played" / "Server" / "universe").mkdir(parents=True)
    by_name = {i["name"]: i for i in inst_svc.list_instances()}
    assert by_name["New"]["has_world"] is False
    assert by_name["Played"]["has_world"] is True
