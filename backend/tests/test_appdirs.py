"""App-data folder resolution: Windows, Linux XDG, legacy ~/HytaleServerManager,
HSM_DATA_DIR override, and the other modules that depend on it."""

import os

import pytest

from utils import appdirs


@pytest.fixture(autouse=True)
def _quiet_legacy_log(monkeypatch):
    monkeypatch.setattr(appdirs, "_legacy_logged", False)


def kw(tmp_path, platform="linux", **env):
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    return dict(platform=platform, environ=env, home=str(home))


def test_override_wins_everywhere(tmp_path):
    for platform in ("linux", "win32", "darwin"):
        k = kw(tmp_path, platform, HSM_DATA_DIR=str(tmp_path / "one"), APPDATA="x")
        assert appdirs.config_dir(**k) == str(tmp_path / "one")
        assert appdirs.data_dir(**k) == str(tmp_path / "one")
        assert appdirs.addons_dir(**k) == os.path.join(str(tmp_path / "one"), "addons")
        assert appdirs.downloader_dir(**k) == os.path.join(str(tmp_path / "one"), "downloader")


def test_blank_override_is_ignored(tmp_path):
    k = kw(tmp_path, HSM_DATA_DIR="   ")
    assert appdirs.config_dir(**k).endswith(os.path.join(".config", "HytaleServerManager"))


def test_windows_uses_appdata(tmp_path):
    k = kw(tmp_path, "win32", APPDATA=str(tmp_path / "Roaming"))
    want = os.path.join(str(tmp_path / "Roaming"), "HytaleServerManager")
    assert appdirs.config_dir(**k) == want
    assert appdirs.data_dir(**k) == want
    assert appdirs.addons_dir(**k) == os.path.join(want, "addons")
    assert appdirs.registry_dir(**k) == want


def test_windows_without_appdata_falls_back_to_home(tmp_path):
    k = kw(tmp_path, "win32")
    assert appdirs.config_dir(**k) == os.path.join(k["home"], "HytaleServerManager")


def test_linux_xdg_defaults(tmp_path):
    k = kw(tmp_path)
    home = k["home"]
    assert appdirs.config_dir(**k) == os.path.join(home, ".config", "HytaleServerManager")
    assert appdirs.data_dir(**k) == os.path.join(home, ".local", "share", "HytaleServerManager")
    assert appdirs.addons_dir(**k) == os.path.join(
        home, ".local", "share", "HytaleServerManager", "addons"
    )
    assert appdirs.registry_dir(**k) == appdirs.data_dir(**k)
    assert appdirs.downloader_dir(**k) == os.path.join(
        home, ".local", "share", "HytaleServerManager", "downloader"
    )


def test_linux_xdg_env_respected_relative_ignored(tmp_path):
    k = kw(tmp_path, XDG_CONFIG_HOME=str(tmp_path / "cfg"), XDG_DATA_HOME="relative/dir")
    assert appdirs.config_dir(**k) == os.path.join(str(tmp_path / "cfg"), "HytaleServerManager")
    assert appdirs.data_dir(**k) == os.path.join(
        k["home"], ".local", "share", "HytaleServerManager"
    )


def test_linux_legacy_settings_kept_only_for_what_exists(tmp_path, capsys):
    k = kw(tmp_path)
    legacy = os.path.join(k["home"], "HytaleServerManager")
    os.makedirs(os.path.join(legacy, "addons"))
    with open(os.path.join(legacy, "settings.json"), "w") as f:
        f.write("{}")
    assert appdirs.config_dir(**k) == legacy
    assert appdirs.addons_dir(**k) == os.path.join(legacy, "addons")
    # Nothing in legacy for the registry: goes to the XDG data dir.
    assert appdirs.registry_dir(**k) == os.path.join(
        k["home"], ".local", "share", "HytaleServerManager"
    )
    # Logged exactly once.
    assert capsys.readouterr().err.count("previous location") == 1


def test_linux_legacy_addons_only_keeps_xdg_config(tmp_path):
    k = kw(tmp_path)
    os.makedirs(os.path.join(k["home"], "HytaleServerManager", "addons"))
    assert appdirs.config_dir(**k) == os.path.join(k["home"], ".config", "HytaleServerManager")
    assert appdirs.addons_dir(**k) == os.path.join(k["home"], "HytaleServerManager", "addons")


def test_override_beats_legacy(tmp_path):
    k = kw(tmp_path, HSM_DATA_DIR=str(tmp_path / "d"))
    os.makedirs(os.path.join(k["home"], "HytaleServerManager"))
    open(os.path.join(k["home"], "HytaleServerManager", "settings.json"), "w").close()
    assert appdirs.config_dir(**k) == str(tmp_path / "d")


def test_macos_keeps_legacy_home_folder(tmp_path):
    k = kw(tmp_path, "darwin")
    assert appdirs.config_dir(**k) == os.path.join(k["home"], "HytaleServerManager")
    assert appdirs.data_dir(**k) == os.path.join(k["home"], "HytaleServerManager")


def test_installed_addon_in_legacy_dir_is_still_found(tmp_path, monkeypatch):
    import plugin_loader

    home = tmp_path / "home"
    addons = home / "HytaleServerManager" / "addons"
    addons.mkdir(parents=True)
    (addons / "experimental_addon.whl").write_bytes(b"x")
    monkeypatch.delenv("HSM_DATA_DIR", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.delenv("APPDATA", raising=False)
    monkeypatch.setattr(os.path, "expanduser", lambda p: str(home) if p == "~" else p)
    monkeypatch.setattr(appdirs.sys, "platform", "linux")
    monkeypatch.setattr(plugin_loader.sys, "frozen", True, raising=False)
    assert str(plugin_loader.get_addons_dir()) == str(addons)


def test_open_path_roots_include_app_dirs(monkeypatch, tmp_path):
    import api.info as info

    monkeypatch.setenv("HSM_DATA_DIR", str(tmp_path / "data"))
    roots = info._open_path_roots()
    assert str(tmp_path / "data") in roots
    assert os.path.join(str(tmp_path / "data"), "addons") in roots


def test_downloader_dir_follows_appdirs(monkeypatch, tmp_path):
    from services import downloader

    monkeypatch.setenv("HSM_DATA_DIR", str(tmp_path / "data"))
    assert downloader._downloader_app_data_dir() == os.path.join(
        str(tmp_path / "data"), "downloader"
    )


def test_registry_path_follows_appdirs(monkeypatch, tmp_path):
    from services import server

    monkeypatch.setenv("HSM_DATA_DIR", str(tmp_path / "data"))
    assert server._registry_path() == os.path.join(str(tmp_path / "data"), "running_servers.json")


def test_linux_legacy_appdata_folder_is_kept_and_wins_over_home(tmp_path):
    appdata = tmp_path / "wine-appdata"
    old = appdata / "HytaleServerManager"
    old.mkdir(parents=True)
    (old / "settings.json").write_text("{}")
    k = kw(tmp_path, APPDATA=str(appdata))
    os.makedirs(os.path.join(k["home"], "HytaleServerManager"))
    open(os.path.join(k["home"], "HytaleServerManager", "settings.json"), "w").close()
    assert appdirs.config_dir(**k) == str(old)


def test_linux_appdata_set_but_empty_uses_xdg(tmp_path):
    k = kw(tmp_path, APPDATA=str(tmp_path / "nothing"))
    assert appdirs.config_dir(**k) == os.path.join(k["home"], ".config", "HytaleServerManager")
