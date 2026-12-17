"""
Backup creation, restoration, listing, and deletion.
"""

import json
import os
import re
import shutil
import threading
import time
import zipfile
from datetime import datetime
from typing import Optional

from config import (
    BACKUP_DIR,
    PATCHLINE_FILE,
    SERVER_DIR,
    VERSION_FILE,
)
from utils.atomic_io import atomic_write_json
from utils.paths import ensure_dir, resolve_instance, resolve_instance_by_name

_META_FILE = "backup_info.json"
# A backup is copied into "<_STAGING_PREFIX><pid>-<name>" and renamed into place
# only after its metadata is written, so an interrupted copy never shows up as a
# (restorable-looking) manual backup. list_backups skips these folders.
_STAGING_PREFIX = ".incomplete-"
# Serializes read-modify-write of backup_info.json (rename vs. the background
# size fill) so neither loses the other's change.
_meta_lock = threading.Lock()
# Backup folders whose size is being computed in the background right now.
_sizing: set[str] = set()
# Backup folders whose size could not be stored; not retried for this process.
_size_failed: set[str] = set()
# Backup folders being deleted right now. The size fill checks this under
# _meta_lock, so it never writes into (or holds a handle in) a folder mid-delete.
_deleting: set[str] = set()


def _path_key(path: str) -> str:
    return os.path.normcase(os.path.abspath(path))


def _valid_size(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


# Backup types. Only SCHEDULED backups are ever deleted automatically (retention).
BACKUP_TYPE_MANUAL = "manual"
BACKUP_TYPE_PRE_UPDATE = "pre-update"
BACKUP_TYPE_SCHEDULED = "scheduled"


# ---------------------------------------------------------------------------
# Data class for backup entries
# ---------------------------------------------------------------------------


class BackupEntry:
    """Represents a single backup folder."""

    def __init__(self, path: str):
        self.path = path
        self.folder_name = os.path.basename(path)

        # Defaults
        # "manual" | "pre-update" | "scheduled". Missing or unreadable metadata
        # stays "manual", so retention (scheduled only) never deletes it.
        self.backup_type = "manual"
        self.label = "Manual backup"
        self.from_version: str | None = None
        self.from_patchline: str | None = None
        self.to_version: str | None = None
        self.to_patchline: str | None = None

        try:
            self.created = datetime.fromtimestamp(os.path.getctime(path))
        except OSError:
            self.created = datetime.min

        self.has_server = os.path.isdir(os.path.join(path, "Server"))
        self.server_was_running = False
        # Total size of the backup folder in bytes; None until recorded.
        self.size_bytes: int | None = None

        # Load metadata if available, otherwise parse legacy folder name
        meta_path = os.path.join(path, _META_FILE)
        if os.path.isfile(meta_path):
            self._load_meta(meta_path)
        else:
            self._parse_legacy_name()

    def _load_meta(self, meta_path: str):
        try:
            with open(meta_path, encoding="utf-8") as f:
                data = json.load(f)
            self.backup_type = data.get("type", self.backup_type)
            self.label = data.get("label", self.label)
            self.from_version = data.get("from_version")
            self.from_patchline = data.get("from_patchline")
            self.to_version = data.get("to_version")
            self.to_patchline = data.get("to_patchline")
            self.server_was_running = bool(data.get("server_was_running"))
            size = data.get("size_bytes")
            if _valid_size(size):
                self.size_bytes = size
            ts = data.get("created")
            if ts:
                self.created = datetime.fromisoformat(ts)
        except Exception:
            pass

    def _parse_legacy_name(self):
        """Try to extract info from old-style folder names for backward compat."""
        name = self.folder_name

        m = re.match(
            r"update from\s+(\S+)\s+\(([^)]+)\)\s+to\s+(\S+)\s+\(([^)]+)\)",
            name,
            re.IGNORECASE,
        )
        if m:
            self.backup_type = "pre-update"
            self.label = "Pre-update backup"
            self.from_version = _short_version(m.group(1))
            self.from_patchline = m.group(2)
            self.to_version = _short_version(m.group(3))
            self.to_patchline = m.group(4)
            return

        if name.lower().startswith("user generated backup"):
            self.backup_type = "manual"
            self.label = "Manual backup"

    @property
    def display_title(self) -> str:
        if self.backup_type == "pre-update":
            return "Pre-update backup"
        return self.label

    @property
    def display_detail(self) -> str:
        parts = []
        if self.from_version:
            parts.append(f"{self.from_version} ({self.from_patchline or '?'})")
        if self.to_version:
            arrow = " \u2192 "
            parts.append(f"{arrow}{self.to_version} ({self.to_patchline or '?'})")
        return "".join(parts) if parts else ""

    def to_dict(self) -> dict:
        """Serialize for JSON API responses."""
        return {
            "folder_name": self.folder_name,
            "backup_type": self.backup_type,
            "label": self.label,
            "display_title": self.display_title,
            "display_detail": self.display_detail,
            "from_version": self.from_version,
            "from_patchline": self.from_patchline,
            "to_version": self.to_version,
            "to_patchline": self.to_patchline,
            "created": self.created.isoformat() if self.created else None,
            "has_server": self.has_server,
            "server_was_running": self.server_was_running,
            "size_bytes": self.size_bytes,
        }

    def __repr__(self):
        return f"BackupEntry({self.folder_name!r})"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _short_version(v: str) -> str:
    if not v:
        return v
    m = re.match(r"(\d{4}\.\d{2}\.\d{2})", v)
    return m.group(1) if m else v


def _folder_size(path: str) -> int:
    """Total bytes of the regular files under ``path`` (symlinks are not followed).

    The top-level backup_info.json is not counted, so the size recorded at
    creation and a later background fill agree.
    """
    total = 0
    root = os.path.normcase(path)
    stack = [path]
    while stack:
        try:
            with os.scandir(stack.pop()) as it:
                for e in it:
                    try:
                        is_junction = getattr(e, "is_junction", None)
                        if e.is_symlink() or (is_junction is not None and is_junction()):
                            continue
                        if e.is_dir(follow_symlinks=False):
                            stack.append(e.path)
                        elif e.is_file(follow_symlinks=False):
                            # The top-level metadata file and its atomic-write temp files
                            # are not part of the backup.
                            if (
                                e.name == _META_FILE or e.name.startswith(_META_FILE + ".")
                            ) and os.path.normcase(os.path.dirname(e.path)) == root:
                                continue
                            total += e.stat(follow_symlinks=False).st_size
                    except OSError:
                        continue
        except OSError:
            continue
    return total


def fill_missing_sizes(entries: list[BackupEntry]) -> None:
    """Record the size of backups made before sizes were stored.

    Walking a backup can take a long time, so this only starts one background
    thread (for the entries not already being sized) and returns at once. The
    result is persisted into backup_info.json, so each backup is walked once.
    Folders without metadata are left alone (writing one would change how
    their legacy name is read). Sizes show up on a later list call.
    """
    todo = []
    with _meta_lock:
        for e in entries:
            key = _path_key(e.path)
            if (
                e.size_bytes is None
                and key not in _sizing
                and key not in _size_failed
                and key not in _deleting
                and os.path.isfile(os.path.join(e.path, _META_FILE))
            ):
                _sizing.add(key)
                todo.append(e.path)
    if not todo:
        return

    def _run() -> None:
        for path in todo:
            key = _path_key(path)
            stored = False
            try:
                size = _folder_size(path)
                with _meta_lock:
                    meta_path = os.path.join(path, _META_FILE)
                    # A delete in progress, or Server gone (deleted outside the app):
                    # don't touch or recreate its metadata file.
                    if (
                        key not in _deleting
                        and os.path.isfile(meta_path)
                        and os.path.isdir(os.path.join(path, "Server"))
                    ):
                        with open(meta_path, encoding="utf-8") as f:
                            data = json.load(f)
                        if isinstance(data, dict):
                            if not _valid_size(data.get("size_bytes")):
                                data["size_bytes"] = size
                                atomic_write_json(meta_path, data)
                            stored = True
            except Exception:
                pass  # best effort; the size stays unknown
            finally:
                with _meta_lock:
                    _sizing.discard(key)
                    if not stored and key not in _deleting:
                        # Don't walk it again on every list call.
                        _size_failed.add(key)

    threading.Thread(target=_run, name="backup-size", daemon=True).start()


def _save_meta(dest: str, backup_type: str, label: str, **extra) -> None:
    data = {
        "type": backup_type,
        "label": label,
        "created": datetime.now().isoformat(),
        **extra,
    }
    atomic_write_json(os.path.join(dest, _META_FILE), data)


def _copy_server_for_backup(
    server_dir: str,
    dest_server_dir: str,
    *,
    exclude_server_cache: bool = False,
) -> None:
    """Copy the Server folder for a backup with optional excludes."""
    ignore = None
    if exclude_server_cache:
        server_dir_norm = os.path.normcase(os.path.normpath(server_dir))

        def _ignore(path: str, names: list[str]) -> list[str]:
            # Only skip Server/.cache at the root of the Server directory.
            if os.path.normcase(os.path.normpath(path)) == server_dir_norm:
                return [".cache"] if ".cache" in names else []
            return []

        ignore = _ignore

    try:
        shutil.copytree(server_dir, dest_server_dir, dirs_exist_ok=True, ignore=ignore)
    except shutil.Error as exc:
        details = ""
        errors = exc.args[0] if exc.args else []
        if isinstance(errors, list) and errors:
            sample = "; ".join(
                str(err[2]) for err in errors[:3] if isinstance(err, tuple) and len(err) >= 3
            )
            details = sample.lower()
        else:
            details = str(exc).lower()

        looks_like_windows_path_limit = (
            "winerror 206" in details
            or "file name too long" in details
            or "path not found" in details
            or "cannot find the path" in details
        )
        if looks_like_windows_path_limit:
            raise RuntimeError(
                "Backup failed while copying files. This is likely a Windows long-path issue. "
                "Try enabling Windows long paths and/or using a shorter server root path."
            ) from exc
        raise


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def _list_backups_in(backup_root: str) -> list[BackupEntry]:
    if not backup_root or not os.path.isdir(backup_root):
        return []
    entries = []
    for name in os.listdir(backup_root):
        if name.startswith(_STAGING_PREFIX):
            continue  # a backup still being written (or an interrupted one)
        full = os.path.join(backup_root, name)
        if os.path.isdir(full):
            entries.append(BackupEntry(full))
    entries.sort(key=lambda e: e.created, reverse=True)
    return entries


def list_backups() -> list[BackupEntry]:
    return _list_backups_in(resolve_instance(BACKUP_DIR))


def list_backups_for_instance(instance_name: str) -> list[BackupEntry]:
    """Backups of a specific instance, newest first."""
    return _list_backups_in(resolve_instance_by_name(instance_name, BACKUP_DIR))


def find_backup(folder_name: str) -> BackupEntry | None:
    """Find a backup by its folder name."""
    for entry in list_backups():
        if entry.folder_name == folder_name:
            return entry
    return None


def _staging_pid(name: str) -> Optional[int]:
    rest = name[len(_STAGING_PREFIX) :]
    pid, _, _ = rest.partition("-")
    return int(pid) if pid.isdigit() else None


def cleanup_stale_staging(instance_name: str) -> list[str]:
    """Remove half-written backup folders left by a manager process that died.

    Only folders whose writer process is gone are removed; a live writer (this
    process, or another manager backend still running) keeps its folder.
    """
    from services.server import _pid_alive

    backup_root = resolve_instance_by_name(instance_name, BACKUP_DIR)
    if not backup_root or not os.path.isdir(backup_root):
        return []
    removed = []
    for name in os.listdir(backup_root):
        if not name.startswith(_STAGING_PREFIX):
            continue
        pid = _staging_pid(name)
        if pid is None or pid == os.getpid() or _pid_alive(pid):
            continue
        path = os.path.join(backup_root, name)
        if os.path.isdir(path) and not os.path.islink(path):
            shutil.rmtree(path, ignore_errors=True)
            removed.append(name)
    return removed


# On Windows an antivirus scan or the search indexer can briefly hold a handle
# inside a folder that was just written, and renaming the folder then fails.
_RENAME_RETRY_DELAYS = (0.1, 0.25, 0.5, 1.0, 2.0, 3.0, 5.0)


def _rename_with_retry(src: str, dst: str) -> None:
    for delay in (*_RENAME_RETRY_DELAYS, None):
        try:
            os.rename(src, dst)
            return
        except PermissionError:
            if delay is None or os.path.exists(dst):
                raise
            time.sleep(delay)


def create_backup_for_instance(
    instance_name: str,
    label: Optional[str] = None,
    *,
    exclude_server_cache: bool = False,
    backup_type: Optional[str] = None,
) -> BackupEntry:
    """Create a backup for a specific instance.

    ``backup_type`` is inferred from the label ("update from ..." is a
    pre-update backup, anything else manual) unless given; only the scheduler
    passes BACKUP_TYPE_SCHEDULED.

    The copy goes into a staging folder that is renamed into place after its
    metadata is written, so a failed or interrupted backup never appears in the
    list. A failed copy is removed.
    """
    from services.server import is_instance_running

    backup_root = ensure_dir(resolve_instance_by_name(instance_name, BACKUP_DIR))
    now = datetime.now()
    folder_name = now.strftime("backup_%Y-%m-%d_%I%M%p")

    server_dir = resolve_instance_by_name(instance_name, SERVER_DIR)
    if not os.path.isdir(server_dir):
        raise FileNotFoundError("No Server folder to backup.")

    # A backup taken while the server is running may capture world files
    # mid-write; record it so the UI can flag the backup as possibly torn.
    from services.server import is_stopping_elsewhere

    server_was_running = is_instance_running(instance_name) or is_stopping_elsewhere(instance_name)

    staging = os.path.join(backup_root, f"{_STAGING_PREFIX}{os.getpid()}-{folder_name}")
    counter = 1
    while True:
        try:
            os.makedirs(staging)  # no exist_ok: each backup owns its staging folder
            break
        except FileExistsError:
            staging = os.path.join(
                backup_root, f"{_STAGING_PREFIX}{os.getpid()}-{folder_name}_{counter}"
            )
            counter += 1

    try:
        _copy_server_for_backup(
            server_dir,
            os.path.join(staging, "Server"),
            exclude_server_cache=exclude_server_cache,
        )

        for name in ("Assets.zip", "start.bat", "start.sh", VERSION_FILE, PATCHLINE_FILE):
            src = resolve_instance_by_name(instance_name, name)
            if os.path.isfile(src):
                shutil.copy2(src, staging)

        extra: dict = {"size_bytes": _folder_size(staging)}
        if server_was_running:
            extra["server_was_running"] = True
        if backup_type == BACKUP_TYPE_SCHEDULED:
            _save_meta(
                staging,
                backup_type=BACKUP_TYPE_SCHEDULED,
                label=label or "Scheduled backup",
                **extra,
            )
        elif label and "update from" in label.lower():
            m = re.match(
                r"update from\s+(\S+)\s+\(([^)]+)\)\s+to\s+(\S+)\s+\(([^)]+)\)",
                label,
                re.IGNORECASE,
            )
            if m:
                _save_meta(
                    staging,
                    backup_type="pre-update",
                    label="Pre-update backup",
                    from_version=m.group(1),
                    from_patchline=m.group(2),
                    to_version=m.group(3),
                    to_patchline=m.group(4),
                    **extra,
                )
            else:
                _save_meta(staging, backup_type="pre-update", label=label, **extra)
        else:
            _save_meta(staging, backup_type="manual", label=label or "Manual backup", **extra)

        # Rename into the first free final name. os.rename never replaces a
        # non-empty folder, so two backups in the same minute can't collide.
        dest = os.path.join(backup_root, folder_name)
        counter = 1
        while True:
            if not os.path.exists(dest):
                try:
                    _rename_with_retry(staging, dest)
                    break
                except OSError:
                    if not os.path.exists(dest):
                        raise
            dest = os.path.join(backup_root, f"{folder_name}_{counter}")
            counter += 1
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise

    return BackupEntry(dest)


def create_backup(
    label: Optional[str] = None, *, exclude_server_cache: bool = False
) -> BackupEntry:
    """Create a backup of the active instance."""
    from services.settings import get_active_instance

    instance_name = get_active_instance()
    if not instance_name:
        raise FileNotFoundError("No active instance selected.")
    return create_backup_for_instance(
        instance_name, label, exclude_server_cache=exclude_server_cache
    )


def _ensure_not_stopping_elsewhere(instance_name: Optional[str]) -> None:
    """Refuse while an old manager backend is still saving this world."""
    from services import server as server_svc

    if server_svc.is_stopping_elsewhere(instance_name):
        raise ValueError(server_svc.STOPPING_ELSEWHERE_MESSAGE)


def _restore_operation(instance_name: Optional[str]):
    """Hold the instance's "restore" operation (refuses while a scheduled backup,
    delete or rename runs; start() refuses while it is held)."""
    import contextlib

    from services import server as server_svc

    if not instance_name:
        return contextlib.nullcontext()
    return server_svc.instance_operation(instance_name, "restore")


def restore_backup(entry: BackupEntry) -> None:
    from services.settings import get_active_instance

    with _restore_operation(get_active_instance()):
        _restore_backup(entry)


def _restore_backup(entry: BackupEntry) -> None:
    from services import autorestart
    from services.server import is_instance_running
    from services.settings import get_active_instance

    if not entry.has_server:
        raise ValueError("Selected backup does not contain a Server folder.")

    backup_server = os.path.join(entry.path, "Server")
    if not os.path.isfile(os.path.join(backup_server, "HytaleServer.jar")):
        raise ValueError(
            "This backup looks incomplete (no Server/HytaleServer.jar inside). "
            "Restoring it would leave a broken install, so nothing was changed."
        )

    active = get_active_instance()

    def _check_stopped() -> None:
        if active and is_instance_running(active):
            raise ValueError("Stop the server before restoring a backup.")
        _ensure_not_stopping_elsewhere(active)

    # Cancels and holds a crash restart, so none can start the server
    # mid-restore, also for a crash reported only after this check.
    autorestart.hold_checked(active, "restore", _check_stopped)

    server_dir = resolve_instance(SERVER_DIR)

    # Stage the restored copy next to the live folder first, so a failed copy
    # (corrupt backup, disk full) never touches the current install.
    staging = server_dir + ".restoring"
    old = server_dir + ".pre-restore"
    for leftover in (staging, old):
        if os.path.isdir(leftover):
            shutil.rmtree(leftover)
    shutil.copytree(backup_server, staging)

    had_server = os.path.isdir(server_dir)
    if had_server:
        create_backup(label="Pre-restore backup")
        os.rename(server_dir, old)
    try:
        os.rename(staging, server_dir)
    except OSError:
        if had_server:
            os.rename(old, server_dir)
        raise
    if had_server:
        shutil.rmtree(old, ignore_errors=True)

    for name in ("Assets.zip", "start.bat", "start.sh", VERSION_FILE, PATCHLINE_FILE):
        src = os.path.join(entry.path, name)
        if os.path.isfile(src):
            shutil.copy2(src, resolve_instance(name))


def rename_backup(entry: BackupEntry, new_label: str) -> None:
    """Update the backup's label in backup_info.json.

    Renaming a scheduled backup makes it a manual one: the user has picked it
    out, so retention must not delete it any more.
    """
    meta_path = os.path.join(entry.path, _META_FILE)
    with _meta_lock:
        _rename_backup_locked(entry, meta_path, new_label)


def _rename_backup_locked(entry: BackupEntry, meta_path: str, new_label: str) -> None:
    data = {}
    if os.path.isfile(meta_path):
        try:
            with open(meta_path, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, json.JSONDecodeError) as exc:
            # Rewriting from scratch would wipe version provenance – refuse.
            raise ValueError(f"Cannot rename: backup metadata is unreadable ({exc}).")
    data["label"] = new_label.strip() or "Manual backup"
    if "type" not in data:
        data["type"] = entry.backup_type
    if data.get("type") == BACKUP_TYPE_SCHEDULED:
        data["type"] = BACKUP_TYPE_MANUAL
        data["was_scheduled"] = True
    if "created" not in data and entry.created:
        data["created"] = entry.created.isoformat()
    atomic_write_json(meta_path, data)


def _rmtree_backup(path: str) -> None:
    """Delete a backup folder, keeping the background size fill out of it."""
    key = _path_key(path)
    with _meta_lock:  # waits for a size write in progress to finish
        _deleting.add(key)
    try:
        shutil.rmtree(path)
    finally:
        with _meta_lock:
            _deleting.discard(key)
            _size_failed.discard(key)


def delete_backup(entry: BackupEntry) -> None:
    if os.path.isdir(entry.path):
        _rmtree_backup(entry.path)


def _is_link_or_junction(path: str) -> bool:
    if os.path.islink(path):
        return True
    isjunction = getattr(os.path, "isjunction", None)
    return bool(isjunction and isjunction(path))


def delete_scheduled_backup(instance_name: str, folder_name: str) -> None:
    """Delete one scheduled backup of *instance_name* (retention only).

    Refuses (ValueError) anything that is not plainly a scheduled backup folder
    directly inside the instance's backups folder: the type is re-read from
    disk right before deleting, so a backup renamed (made manual) meanwhile, or
    one with unreadable metadata, is kept.
    """
    if (
        not folder_name
        or folder_name in (".", "..")
        or "/" in folder_name
        or "\\" in folder_name
        or folder_name.startswith(_STAGING_PREFIX)
    ):
        raise ValueError(f"Refusing to delete backup {folder_name!r}: invalid name.")
    backup_root = resolve_instance_by_name(instance_name, BACKUP_DIR)
    if not backup_root:
        raise ValueError("No servers folder configured.")
    path = os.path.join(backup_root, folder_name)
    if _is_link_or_junction(path) or not os.path.isdir(path):
        raise ValueError(f"Refusing to delete backup {folder_name!r}: not a backup folder.")
    if os.path.normcase(os.path.realpath(os.path.dirname(path))) != os.path.normcase(
        os.path.realpath(backup_root)
    ):
        raise ValueError(f"Refusing to delete backup {folder_name!r}: outside the backups folder.")
    entry = BackupEntry(path)
    if entry.backup_type != BACKUP_TYPE_SCHEDULED:
        raise ValueError(f"Refusing to delete backup {folder_name!r}: not a scheduled backup.")
    _rmtree_backup(path)


# ---------------------------------------------------------------------------
# Hytale world backups (universe snapshots from --backup / /backup)
# ---------------------------------------------------------------------------


def list_hytale_world_backups() -> list[dict]:
    """List .zip backups created by Hytale (--backup, /backup). Path: Server/backups/."""
    from config import SERVER_DIR

    backups_root = resolve_instance(SERVER_DIR, "backups")
    if not os.path.isdir(backups_root):
        return []
    entries = []
    for name in os.listdir(backups_root):
        if name == "archive":
            archive_dir = os.path.join(backups_root, name)
            if os.path.isdir(archive_dir):
                for sub in os.listdir(archive_dir):
                    if sub.lower().endswith(".zip"):
                        full = os.path.join(archive_dir, sub)
                        if os.path.isfile(full):
                            try:
                                mtime = os.path.getmtime(full)
                                size = os.path.getsize(full)
                            except OSError:
                                mtime = 0
                                size = 0
                            entries.append(
                                {
                                    "filename": sub,
                                    "path": f"backups/archive/{sub}",
                                    "created": datetime.fromtimestamp(mtime).isoformat()
                                    if mtime
                                    else None,
                                    "size_bytes": size,
                                    "archived": True,
                                }
                            )
        elif name.lower().endswith(".zip"):
            full = os.path.join(backups_root, name)
            if os.path.isfile(full):
                try:
                    mtime = os.path.getmtime(full)
                    size = os.path.getsize(full)
                except OSError:
                    mtime = 0
                    size = 0
                entries.append(
                    {
                        "filename": name,
                        "path": f"backups/{name}",
                        "created": datetime.fromtimestamp(mtime).isoformat() if mtime else None,
                        "size_bytes": size,
                        "archived": False,
                    }
                )
    entries.sort(key=lambda e: e["created"] or "", reverse=True)
    return entries


def get_hytale_world_backups_folder() -> str:
    """Absolute path to Server/backups (Hytale world snapshots)."""
    from config import SERVER_DIR

    return resolve_instance(SERVER_DIR, "backups")


def restore_hytale_world_backup(filename: str) -> None:
    """
    Restore a Hytale world backup (.zip from Server/backups/).
    Creates a pre-restore backup of current universe first.
    Server must be stopped.
    """
    from services.settings import get_active_instance

    with _restore_operation(get_active_instance()):
        _restore_hytale_world_backup(filename)


def _restore_hytale_world_backup(filename: str) -> None:
    from config import SERVER_DIR
    from services import autorestart
    from services.server import is_instance_running
    from services.settings import get_active_instance

    active = get_active_instance()

    def _check_stopped() -> None:
        if active and is_instance_running(active):
            raise ValueError("Stop the server before restoring a world backup.")
        _ensure_not_stopping_elsewhere(active)

    autorestart.hold_checked(active, "restore", _check_stopped)  # see restore_backup

    server_dir = resolve_instance(SERVER_DIR)
    backups_root = os.path.join(server_dir, "backups")
    universe_dir = os.path.join(server_dir, "universe")

    # Resolve source zip path (main backups/ or backups/archive/)
    if "/" in filename or "\\" in filename:
        raise ValueError("Invalid filename")
    if filename.lower().endswith(".zip"):
        base_name = filename
    else:
        base_name = filename + ".zip"

    # Resolve source zip (main backups/ or backups/archive/)
    source_zip = None
    for sub in ["", "archive"]:
        candidate = (
            os.path.join(backups_root, sub, base_name)
            if sub
            else os.path.join(backups_root, base_name)
        )
        if os.path.isfile(candidate):
            source_zip = candidate
            break
    if not source_zip:
        raise FileNotFoundError(f"World backup not found: {base_name}")

    ensure_dir(backups_root)

    # 1) Extract the selected backup into a staging folder first – if the zip
    # is corrupt or the disk fills, the live universe is left untouched.
    from utils.safe_zip import safe_extractall

    staging = universe_dir + ".restoring"
    old = universe_dir + ".pre-restore"
    for leftover in (staging, old):
        if os.path.isdir(leftover):
            shutil.rmtree(leftover)
    os.makedirs(staging)
    try:
        safe_extractall(source_zip, staging)
    except zipfile.BadZipFile as exc:
        shutil.rmtree(staging, ignore_errors=True)
        raise ValueError(
            f"This world backup is corrupt or incomplete ({exc}). Nothing was changed."
        )
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise

    # Zip may contain "universe/" at root or contents at root
    extracted_universe = os.path.join(staging, "universe")
    new_universe_src = extracted_universe if os.path.isdir(extracted_universe) else staging

    # 2) Create pre-restore zip of the current universe
    if os.path.isdir(universe_dir):
        pre_restore_name = datetime.now().strftime("pre-restore_%Y-%m-%d_%H-%M.zip")
        pre_restore_path = os.path.join(backups_root, pre_restore_name)
        with zipfile.ZipFile(pre_restore_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for root, _, files in os.walk(universe_dir):
                for f in files:
                    path = os.path.join(root, f)
                    arcname = os.path.relpath(path, os.path.dirname(universe_dir))
                    zf.write(path, arcname)

    # 3) Swap the staged universe into place (renames, so failure is recoverable)
    had_universe = os.path.isdir(universe_dir)
    if had_universe:
        os.rename(universe_dir, old)
    try:
        os.rename(new_universe_src, universe_dir)
    except OSError:
        if had_universe:
            os.rename(old, universe_dir)
        raise
    shutil.rmtree(staging, ignore_errors=True)
    if had_universe:
        shutil.rmtree(old, ignore_errors=True)
