"""HSM_DEV_ADDON (maintainer dev launcher) must have no effect in a built (frozen) app."""

import sys

import pytest

import plugin_loader


class _FakeAddon:
    def __init__(self):
        self.license_key = "unset"

    def register(self, app, license_key=None):
        self.license_key = license_key
        return ["fake"]


@pytest.fixture
def dev_addon(tmp_path, monkeypatch):
    wheel = tmp_path / "dev" / "experimental_addon.whl"
    wheel.parent.mkdir()
    wheel.write_bytes(b"PK fake")
    addons_dir = tmp_path / "addons"
    monkeypatch.setenv("HSM_DEV_ADDON", str(wheel))
    monkeypatch.setenv("HSM_DEV_LICENSE_KEY", "dev-license")
    monkeypatch.setattr(plugin_loader, "_get_addons_dir", lambda: addons_dir)
    monkeypatch.setattr(plugin_loader, "_dev_addon_ignored_logged", False)
    monkeypatch.delattr(sys, "frozen", raising=False)
    fake = _FakeAddon()
    loaded_from = []

    def fake_load(path):
        loaded_from.append(path)
        return fake

    monkeypatch.setattr(plugin_loader, "_load_addon_module", fake_load)
    monkeypatch.setattr(plugin_loader, "experimental_addon_loaded", False)
    monkeypatch.setattr(plugin_loader, "experimental_addon_features", [])
    return wheel, fake, loaded_from, monkeypatch


def _freeze(monkeypatch):
    monkeypatch.setattr(sys, "frozen", True, raising=False)


def test_source_run_honours_dev_addon(dev_addon):
    wheel, fake, loaded_from, _ = dev_addon
    assert plugin_loader.dev_addon_env_value() == str(wheel)
    assert plugin_loader.get_experimental_addon_artifact_path() == wheel
    assert plugin_loader.load_experimental_addon(app=None) is True
    assert loaded_from == [wheel]
    assert fake.license_key == "dev"


def test_frozen_build_ignores_dev_addon_path(dev_addon):
    wheel, fake, loaded_from, mp = dev_addon
    _freeze(mp)
    assert plugin_loader.dev_addon_env_value() is None
    assert plugin_loader.get_experimental_addon_artifact_path() is None
    # Nothing in the (empty) addons dir, and the env path is not loaded.
    assert plugin_loader.load_experimental_addon(app=None) is False
    assert loaded_from == []


def test_frozen_build_uses_saved_license_not_dev(dev_addon, tmp_path):
    wheel, fake, loaded_from, mp = dev_addon
    _freeze(mp)
    real = tmp_path / "addons" / "experimental_addon.whl"
    real.parent.mkdir(exist_ok=True)
    real.write_bytes(b"PK real")
    from services import settings as app_settings

    mp.setattr(app_settings, "load", lambda: {"experimental_addon_license_key": "saved-key"})
    assert app_settings.get_experimental_addon_license_key() == "saved-key"
    assert plugin_loader.load_experimental_addon(app=None) is True
    assert loaded_from == [real]
    assert fake.license_key == "saved-key"


def test_source_run_dev_license_key_from_env(dev_addon):
    _, _, _, mp = dev_addon
    from services import settings as app_settings

    mp.setattr(app_settings, "load", lambda: {"experimental_addon_license_key": "saved-key"})
    assert app_settings.get_experimental_addon_license_key() == "dev-license"


def test_frozen_ignore_is_logged_once(dev_addon, capsys):
    _, _, _, mp = dev_addon
    _freeze(mp)
    for _ in range(3):
        plugin_loader.dev_addon_env_value()
    err = capsys.readouterr().err
    assert err.count("HSM_DEV_ADDON is set but ignored") == 1


def test_unset_env_is_silent_when_frozen(dev_addon, capsys):
    _, _, _, mp = dev_addon
    _freeze(mp)
    mp.delenv("HSM_DEV_ADDON")
    assert plugin_loader.dev_addon_env_value() is None
    assert "ignored" not in capsys.readouterr().err
