"""Tests for backup/restore guards: no restore while running, no restore of
incomplete backups, staged world-restore that survives corrupt zips."""

import json
import os
import threading
import time
import zipfile

import pytest

import services.backup as bk
import services.server as server_svc
import services.settings as settings


@pytest.fixture
def instance_env(monkeypatch, tmp_path):
    """Isolated root with one active instance that has a Server folder."""
    settings_dir = tmp_path / "appdata" / "HytaleServerManager"
    settings_dir.mkdir(parents=True)
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)

    root = tmp_path / "servers"
    inst = root / "Alpha"
    server = inst / "Server"
    server.mkdir(parents=True)
    (server / "HytaleServer.jar").write_bytes(b"jar")
    (server / "universe").mkdir()
    (server / "universe" / "world.dat").write_bytes(b"world-v1")

    settings.set_root_dir(str(root))
    settings.set_active_instance("Alpha")
    return {"root": root, "instance": inst, "server": server}


def _make_backup_entry(path, with_jar=True):
    server = os.path.join(path, "Server")
    os.makedirs(server, exist_ok=True)
    if with_jar:
        with open(os.path.join(server, "HytaleServer.jar"), "wb") as f:
            f.write(b"backup-jar")
    return bk.BackupEntry(str(path))


def test_restore_refuses_while_running(instance_env, tmp_path, monkeypatch):
    entry = _make_backup_entry(tmp_path / "bk1")
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: True)
    with pytest.raises(ValueError, match="Stop the server"):
        bk.restore_backup(entry)
    # Live server untouched
    assert (instance_env["server"] / "HytaleServer.jar").read_bytes() == b"jar"


def test_restore_refuses_incomplete_backup(instance_env, tmp_path):
    entry = _make_backup_entry(tmp_path / "bk2", with_jar=False)
    with pytest.raises(ValueError, match="incomplete"):
        bk.restore_backup(entry)
    assert (instance_env["server"] / "HytaleServer.jar").read_bytes() == b"jar"


def test_restore_swaps_in_backup(instance_env, tmp_path, monkeypatch):
    entry = _make_backup_entry(tmp_path / "bk3")
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: False)
    bk.restore_backup(entry)
    assert (instance_env["server"] / "HytaleServer.jar").read_bytes() == b"backup-jar"
    # No staging leftovers
    inst = instance_env["instance"]
    assert not (inst / "Server.restoring").exists()
    assert not (inst / "Server.pre-restore").exists()


def test_world_restore_corrupt_zip_preserves_universe(instance_env, monkeypatch):
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: False)
    backups = instance_env["server"] / "backups"
    backups.mkdir()
    (backups / "bad.zip").write_bytes(b"this is not a zip file")

    with pytest.raises(ValueError, match="corrupt"):
        bk.restore_hytale_world_backup("bad.zip")

    # The live universe must be untouched
    assert (instance_env["server"] / "universe" / "world.dat").read_bytes() == b"world-v1"


def test_world_restore_happy_path(instance_env, monkeypatch):
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: False)
    backups = instance_env["server"] / "backups"
    backups.mkdir()
    good = backups / "good.zip"
    with zipfile.ZipFile(good, "w") as zf:
        zf.writestr("universe/world.dat", b"world-v2")

    bk.restore_hytale_world_backup("good.zip")

    assert (instance_env["server"] / "universe" / "world.dat").read_bytes() == b"world-v2"
    # Pre-restore snapshot of the old universe was created
    pre = [p for p in os.listdir(backups) if p.startswith("pre-restore_")]
    assert len(pre) == 1
    # No staging leftovers
    assert not (instance_env["server"] / "universe.restoring").exists()
    assert not (instance_env["server"] / "universe.pre-restore").exists()


def test_backup_records_server_was_running(instance_env, monkeypatch):
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: True)
    entry = bk.create_backup(label="While running")
    with open(os.path.join(entry.path, "backup_info.json"), encoding="utf-8") as f:
        meta = json.load(f)
    assert meta["server_was_running"] is True
    assert entry.to_dict()["server_was_running"] is True


def test_rename_backup_preserves_metadata(instance_env, monkeypatch, tmp_path):
    monkeypatch.setattr(server_svc, "is_instance_running", lambda name: False)
    entry = bk.create_backup(label="update from 1.0 (release) to 2.0 (release)")
    bk.rename_backup(entry, "My renamed backup")
    with open(os.path.join(entry.path, "backup_info.json"), encoding="utf-8") as f:
        meta = json.load(f)
    assert meta["label"] == "My renamed backup"
    assert meta["from_version"] == "1.0"
    assert meta["to_version"] == "2.0"


# ---------------------------------------------------------------------------
# Backup size
# ---------------------------------------------------------------------------


def _meta_path(entry):
    return os.path.join(entry.path, "backup_info.json")


def test_create_backup_records_size(instance_env):
    (instance_env["server"] / "universe" / "big.bin").write_bytes(b"x" * 1000)
    entry = bk.create_backup_for_instance("Alpha", "mine")
    expected = sum(
        os.path.getsize(os.path.join(d, f)) for d, _, fs in os.walk(entry.path) for f in fs
    ) - os.path.getsize(_meta_path(entry))
    assert bk._folder_size(entry.path) == expected
    assert entry.size_bytes is not None
    assert entry.size_bytes >= 1000 + len(b"jar") + len(b"world-v1")
    assert entry.size_bytes == expected
    with open(_meta_path(entry), encoding="utf-8") as f:
        assert json.load(f)["size_bytes"] == entry.size_bytes
    listed = bk.list_backups_for_instance("Alpha")
    assert [e.to_dict()["size_bytes"] for e in listed] == [entry.size_bytes]


@pytest.mark.parametrize(
    "kwargs",
    [
        {"label": "update from 1.0 (release) to 2.0 (release)"},
        {"backup_type": bk.BACKUP_TYPE_SCHEDULED},
    ],
)
def test_pre_update_and_scheduled_backups_record_size(instance_env, kwargs):
    entry = bk.create_backup_for_instance("Alpha", **kwargs)
    assert entry.size_bytes is not None and entry.size_bytes > 0


def test_rename_keeps_size(instance_env):
    entry = bk.create_backup_for_instance("Alpha", "a")
    bk.rename_backup(entry, "b")
    again = bk.BackupEntry(entry.path)
    assert again.label == "b"
    assert again.size_bytes == entry.size_bytes


def _strip_size(entry):
    with open(_meta_path(entry), encoding="utf-8") as f:
        data = json.load(f)
    del data["size_bytes"]
    with open(_meta_path(entry), "w", encoding="utf-8") as f:
        json.dump(data, f)


@pytest.fixture(autouse=True)
def _reset_size_state():
    for name in ("_sizing", "_size_failed", "_deleting"):
        getattr(bk, name).clear()
    yield
    for name in ("_sizing", "_size_failed", "_deleting"):
        getattr(bk, name).clear()


def _wait_idle():
    for _ in range(200):
        if not bk._sizing:
            return
        time.sleep(0.05)
    raise AssertionError("background size fill did not finish")


def _set_size_field(entry, value):
    with open(_meta_path(entry), encoding="utf-8") as f:
        data = json.load(f)
    data["size_bytes"] = value
    with open(_meta_path(entry), "w", encoding="utf-8") as f:
        json.dump(data, f)


@pytest.mark.parametrize("bad", [None, -5, "12", True])
def test_invalid_stored_size_is_overwritten(instance_env, bad):
    entry = bk.create_backup_for_instance("Alpha", "old")
    real_size = entry.size_bytes
    _set_size_field(entry, bad)
    entry = bk.BackupEntry(entry.path)
    assert entry.size_bytes is None
    bk.fill_missing_sizes([entry])
    _wait_idle()
    assert bk.BackupEntry(entry.path).size_bytes == real_size


def test_failed_fill_is_not_retried_on_every_list(instance_env, monkeypatch):
    entry = bk.create_backup_for_instance("Alpha", "old")
    _strip_size(entry)
    entry = bk.BackupEntry(entry.path)
    calls = []

    def failing(path):
        calls.append(path)
        raise OSError("disk went away")

    monkeypatch.setattr(bk, "_folder_size", failing)
    bk.fill_missing_sizes([entry])
    _wait_idle()
    bk.fill_missing_sizes([entry])
    _wait_idle()
    assert len(calls) == 1
    assert bk.BackupEntry(entry.path).size_bytes is None


def test_fill_never_writes_into_a_backup_being_deleted(instance_env, monkeypatch):
    entry = bk.create_backup_for_instance("Alpha", "old")
    _strip_size(entry)
    entry = bk.BackupEntry(entry.path)
    walked = threading.Event()
    release = threading.Event()
    real = bk._folder_size

    def slow(path):
        walked.set()
        release.wait(5)
        return real(path)

    monkeypatch.setattr(bk, "_folder_size", slow)
    bk.fill_missing_sizes([entry])
    assert walked.wait(5)
    writes = []
    monkeypatch.setattr(bk, "atomic_write_json", lambda *a, **k: writes.append(a))
    real_rmtree = bk.shutil.rmtree

    def rmtree_then_release(path, *a, **k):
        # The walk finishes while the delete is in progress.
        release.set()
        time.sleep(0.2)
        real_rmtree(path, *a, **k)

    monkeypatch.setattr(bk.shutil, "rmtree", rmtree_then_release)
    bk.delete_backup(entry)
    _wait_idle()
    assert writes == []
    assert not os.path.exists(entry.path)
    assert not bk._deleting


def test_folder_size_ignores_metadata_temp_files(tmp_path):
    root = tmp_path / "b"
    (root / "Server").mkdir(parents=True)
    (root / "Server" / "x.bin").write_bytes(b"x" * 100)
    (root / "backup_info.json").write_text("{}")
    (root / "backup_info.json.abc123.tmp").write_text("{" * 50)
    assert bk._folder_size(str(root)) == 100


def test_missing_size_lists_as_null_without_walking(instance_env, monkeypatch):
    entry = bk.create_backup_for_instance("Alpha", "old")
    _strip_size(entry)

    def boom(path):
        raise AssertionError("list path must not walk backup folders")

    monkeypatch.setattr(bk, "_folder_size", boom)
    listed = bk.list_backups_for_instance("Alpha")
    assert [e.to_dict()["size_bytes"] for e in listed] == [None]


def test_fill_missing_sizes_runs_in_background_and_persists(instance_env, monkeypatch):
    entry = bk.create_backup_for_instance("Alpha", "old")
    real_size = entry.size_bytes
    _strip_size(entry)
    entry = bk.BackupEntry(entry.path)
    assert entry.size_bytes is None

    started = threading.Event()
    release = threading.Event()
    real = bk._folder_size

    def slow(path):
        started.set()
        release.wait(5)
        return real(path)

    monkeypatch.setattr(bk, "_folder_size", slow)
    bk.fill_missing_sizes([entry])  # returns while the walk is still blocked
    assert started.wait(5)
    assert bk.BackupEntry(entry.path).size_bytes is None
    bk.fill_missing_sizes([entry])  # already in flight: no second walk
    release.set()
    for _ in range(100):
        if bk.BackupEntry(entry.path).size_bytes is not None:
            break
        time.sleep(0.05)
    assert bk.BackupEntry(entry.path).size_bytes == real_size
    for _ in range(100):
        if bk._path_key(entry.path) not in bk._sizing:
            break
        time.sleep(0.05)
    assert bk._path_key(entry.path) not in bk._sizing


def test_fill_missing_sizes_skips_folders_without_metadata(instance_env, tmp_path, monkeypatch):
    entry = _make_backup_entry(tmp_path / "legacy")
    monkeypatch.setattr(bk, "_folder_size", lambda p: pytest.fail("walked"))
    bk.fill_missing_sizes([entry])
    assert not os.path.exists(_meta_path(entry))


def test_list_endpoint_returns_size_and_never_blocks_on_a_walk(instance_env, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.backups import router

    entry = bk.create_backup_for_instance("Alpha", "old")
    real_size = entry.size_bytes
    _strip_size(entry)

    app = FastAPI()
    app.include_router(router, prefix="/api/backups")
    client = TestClient(app)

    release = threading.Event()
    real = bk._folder_size

    def blocked(path):
        release.wait(10)
        return real(path)

    monkeypatch.setattr(bk, "_folder_size", blocked)
    try:
        t0 = time.monotonic()
        res = client.get("/api/backups")
        assert time.monotonic() - t0 < 3
        assert res.status_code == 200
        assert [b["size_bytes"] for b in res.json()] == [None]
    finally:
        release.set()
        for _ in range(200):
            if not bk._sizing:
                break
            time.sleep(0.05)
    assert not bk._sizing
    res = client.get("/api/backups")
    assert [b["size_bytes"] for b in res.json()] == [real_size]
