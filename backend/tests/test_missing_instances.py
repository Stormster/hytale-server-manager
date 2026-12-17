"""Missing-server detection and the forget action (never touches the disk)."""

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


def test_forget_removes_keys(root_env):
    (root_env / "Here").mkdir()
    settings.set_instance_order(["Here", "Gone"])
    settings.set_instance_port("Gone", 5520, 5620)
    settings.set_instance_server_settings("Gone", {"ram_max_gb": 4})
    settings.set_active_instance("Gone")
    out = inst_svc.forget_missing_instances(["Gone"])
    assert out["missing"] == []
    assert settings.get_instance_order() == ["Here"]
    assert "Gone" not in settings.get_instance_ports()
    assert "Gone" not in settings.get_instance_server_settings()
    assert settings.get_active_instance() == ""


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


def test_forget_ignores_unknown_and_traversal_names(root_env):
    settings.set_instance_order(["Gone"])
    inst_svc.forget_missing_instances(["../x", "Never Heard Of It"])
    assert settings.get_instance_order() == ["Gone"]


def test_forget_never_touches_disk(root_env):
    (root_env / "Live").mkdir()
    (root_env / "Live" / "world.dat").write_text("x")
    (root_env / "stray.txt").write_text("y")
    settings.set_instance_order(["Live", "Gone"])
    before = _snapshot(root_env)
    inst_svc.forget_missing_instances(["Live", "Gone", "stray.txt"])
    assert _snapshot(root_env) == before


def test_forget_with_root_missing_changes_nothing(root_env):
    settings.set_instance_order(["Gone"])
    root_env.rmdir()
    inst_svc.forget_missing_instances(["Gone"])
    assert settings.get_instance_order() == ["Gone"]
