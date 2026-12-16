"""POST /api/info/open-path: folders under known roots open, files are only
revealed (never run), and anything outside the roots is refused."""

import os
import sys

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import api.info as info
import plugin_loader
import services.settings as settings


@pytest.fixture
def env(monkeypatch, tmp_path):
    settings_dir = tmp_path / "appdata" / "HytaleServerManager"
    settings_dir.mkdir(parents=True)
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)
    addons = settings_dir / "addons"
    addons.mkdir()
    monkeypatch.setattr(plugin_loader, "get_addons_dir", lambda: addons)

    root = tmp_path / "servers"
    (root / "Alpha" / "Server" / "mods").mkdir(parents=True)
    settings.set_root_dir(str(root))

    outside = tmp_path / "elsewhere"
    outside.mkdir()

    launched = []
    monkeypatch.setattr(info.subprocess, "Popen", lambda cmd, **kw: launched.append(cmd))
    monkeypatch.setattr(info.subprocess, "run", lambda cmd, **kw: launched.append(cmd))

    app = FastAPI()
    app.include_router(info.router, prefix="/api")
    return {
        "client": TestClient(app),
        "root": root,
        "settings_dir": settings_dir,
        "outside": outside,
        "launched": launched,
    }


def _post(env, path):
    return env["client"].post("/api/info/open-path", json={"path": str(path)})


def _resolved(path):
    return os.path.realpath(str(path))


def test_instance_folder_opens(env):
    target = env["root"] / "Alpha" / "Server" / "mods"
    r = _post(env, target)
    assert r.status_code == 200, r.text
    assert env["launched"] == [info._reveal_command(_resolved(target), True, sys.platform)]


def test_root_and_app_data_folders_open(env):
    assert _post(env, env["root"]).status_code == 200
    assert _post(env, env["settings_dir"]).status_code == 200
    assert _post(env, env["settings_dir"] / "addons").status_code == 200
    assert len(env["launched"]) == 3


def test_file_is_revealed_not_opened(env):
    exe = env["root"] / "hytale-downloader-windows-amd64.exe"
    exe.write_bytes(b"MZ")
    r = _post(env, exe)
    assert r.status_code == 200, r.text
    expected = info._reveal_command(_resolved(exe), False, sys.platform)
    assert env["launched"] == [expected]
    # Whatever the platform, the file is never the thing being opened.
    assert expected != ["explorer", _resolved(exe)]
    assert expected != ["xdg-open", _resolved(exe)]
    assert expected != ["open", _resolved(exe)]


def test_path_outside_roots_is_refused(env):
    r = _post(env, env["outside"])
    assert r.status_code == 403
    assert r.json()["ok"] is False
    assert env["launched"] == []


def test_dotdot_escape_is_refused(env):
    r = _post(env, os.path.join(str(env["root"]), "Alpha", "..", "..", "elsewhere"))
    assert r.status_code == 403
    assert env["launched"] == []


def test_sibling_with_root_prefix_is_refused(env):
    sibling = env["root"].parent / (env["root"].name + "-evil")
    sibling.mkdir()
    r = _post(env, sibling)
    assert r.status_code == 403
    assert env["launched"] == []


def test_symlink_out_of_root_is_refused(env):
    link = env["root"] / "Alpha" / "link-out"
    try:
        os.symlink(str(env["outside"]), str(link), target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks not permitted here")
    r = _post(env, link)
    assert r.status_code == 403
    assert env["launched"] == []


def test_missing_path_under_root_is_400(env):
    r = _post(env, env["root"] / "Alpha" / "nope")
    assert r.status_code == 400
    assert env["launched"] == []


def test_empty_path_is_400(env):
    r = _post(env, "   ")
    assert r.status_code == 400
    assert env["launched"] == []


def test_no_root_configured_still_allows_app_data_only(env, monkeypatch):
    monkeypatch.setattr(settings, "get_root_dir", lambda: "")
    assert _post(env, env["root"] / "Alpha").status_code == 403
    assert _post(env, env["settings_dir"]).status_code == 200


@pytest.mark.parametrize(
    "platform,is_dir,expected",
    [
        ("win32", True, ["explorer", "P"]),
        ("win32", False, 'explorer /select,"P"'),
        # macOS: .app bundles are directories, so directories are revealed too.
        ("darwin", True, ["open", "-R", "P"]),
        ("darwin", False, ["open", "-R", "P"]),
        ("linux", True, ["xdg-open", "P"]),
    ],
)
def test_reveal_command_per_platform(platform, is_dir, expected):
    assert info._reveal_command("P", is_dir, platform) == expected


def test_reveal_command_linux_file_opens_parent():
    f = os.path.join("srv", "Alpha", "run.sh")
    assert info._reveal_command(f, False, "linux") == ["xdg-open", os.path.join("srv", "Alpha")]
