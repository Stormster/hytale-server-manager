"""
Server instance management – list, create, import, delete.
"""

import json
import os
import re
import shutil
from datetime import datetime

from services import settings


def _sanitize_folder_name(name: str) -> str:
    """Convert user-friendly name to filesystem-safe folder name.
    Keeps spaces for display; removes only invalid filesystem chars.
    """
    # Replace invalid filesystem chars with dash
    safe = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "-", name)
    # Collapse multiple dashes
    safe = re.sub(r"-+", "-", safe)
    # Strip leading/trailing dashes and whitespace
    safe = safe.strip("-").strip()
    return safe or name.strip() or "instance"


def _validate_instance_name(name: str) -> None:
    """Raise ValueError if name is not safe (path traversal, separators, etc.)."""
    if not name or not name.strip():
        raise ValueError("Instance name is required")
    if name != name.strip():
        raise ValueError("Instance name must not have leading/trailing whitespace")
    if ".." in name or name == "." or "/" in name or "\\" in name:
        raise ValueError("Invalid instance name")
    if os.path.isabs(name):
        raise ValueError("Invalid instance name")
    if len(name) >= 2 and name[1] == ":":
        raise ValueError("Invalid instance name")


def _resolve_instance_path(root: str, name: str) -> str:
    """Return canonical path for instance. Raises ValueError if outside root."""
    _validate_instance_name(name)
    root_abs = os.path.abspath(root)
    path = os.path.abspath(os.path.join(root, name))
    if not path.startswith(root_abs + os.sep) and path != root_abs:
        if root_abs.endswith(os.sep) and path.startswith(root_abs):
            pass
        else:
            raise ValueError("Invalid instance name")
    if path == root_abs:
        raise ValueError("Invalid instance name")
    return path


def list_instances() -> list[dict]:
    """Scan root_dir for instance subfolders (excluding ignored). Ordered by instance_order."""
    root = settings.get_root_dir()
    if not root or not os.path.isdir(root):
        return []

    ignored = set(settings.get_ignored_instances())
    order = settings.get_instance_order()

    def sort_key(name: str) -> tuple[int, str]:
        try:
            idx = order.index(name)
            return (idx, name)
        except ValueError:
            return (len(order), name)

    instances = []
    all_names = [
        n
        for n in os.listdir(root)
        if n not in ignored and not n.startswith(".") and os.path.isdir(os.path.join(root, n))
    ]
    for name in sorted(all_names, key=sort_key):
        full = os.path.join(root, name)
        if not os.path.isdir(full) or name.startswith("."):
            continue

        jar = os.path.join(full, "Server", "HytaleServer.jar")
        installed = os.path.isfile(jar)

        version = "unknown"
        vf = os.path.join(full, "server_version.txt")
        if os.path.isfile(vf):
            try:
                with open(vf) as f:
                    version = f.read().strip() or "unknown"
            except Exception:
                pass

        patchline = "release"
        pf = os.path.join(full, "server_patchline.txt")
        if os.path.isfile(pf):
            try:
                with open(pf) as f:
                    patchline = f.read().strip() or "release"
            except Exception:
                pass

        # Ports: assign on first list if missing, then read for display
        game_port = None
        webserver_port = None
        try:
            from services.ports import assign_port_for_instance, get_instance_ports_display
            from services.settings import get_root_dir

            root = get_root_dir()
            if root and installed:
                # Ensure port assigned (idempotent) so we display correct values
                assign_port_for_instance(name)
                ports_map = get_instance_ports_display([name], root)
                if name in ports_map:
                    game_port = ports_map[name].get("game")
                    webserver_port = ports_map[name].get("webserver")
        except Exception:
            pass

        # Last backup: most recent from manager (instance/backups) or Hytale native (Server/backups/*.zip)
        last_backup_created = None
        best_created = None

        # 1) Manager backups: instance/backups/ folders with backup_info.json or folder ctime
        manager_backup_dir = os.path.join(full, "backups")
        if os.path.isdir(manager_backup_dir):
            meta_file = "backup_info.json"
            for sub in os.listdir(manager_backup_dir):
                sub_path = os.path.join(manager_backup_dir, sub)
                if not os.path.isdir(sub_path):
                    continue
                meta = os.path.join(sub_path, meta_file)
                try:
                    if os.path.isfile(meta):
                        with open(meta, encoding="utf-8") as f:
                            data = json.load(f)
                        ts = data.get("created")
                        if ts is not None:
                            try:
                                if isinstance(ts, (int, float)):
                                    dt = datetime.fromtimestamp(ts)
                                else:
                                    s = str(ts).strip()
                                    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
                                if best_created is None or dt > best_created:
                                    best_created = dt
                            except (ValueError, OSError):
                                pass
                    else:
                        ctime = os.path.getctime(sub_path)
                        dt = datetime.fromtimestamp(ctime)
                        if best_created is None or dt > best_created:
                            best_created = dt
                except Exception:
                    pass

        # 2) Hytale native backups: Server/backups/*.zip and Server/backups/archive/*.zip
        def scan_zip_backups(dir_path: str) -> None:
            nonlocal best_created
            if not os.path.isdir(dir_path):
                return
            for name in os.listdir(dir_path):
                if not name.endswith(".zip"):
                    continue
                zip_path = os.path.join(dir_path, name)
                if not os.path.isfile(zip_path):
                    continue
                try:
                    mtime = os.path.getmtime(zip_path)
                    dt = datetime.fromtimestamp(mtime)
                    if best_created is None or dt > best_created:
                        best_created = dt
                except Exception:
                    pass

        server_backup_dir = os.path.join(full, "Server", "backups")
        scan_zip_backups(server_backup_dir)
        scan_zip_backups(os.path.join(server_backup_dir, "archive"))

        if best_created:
            last_backup_created = best_created.isoformat()

        instances.append(
            {
                "name": name,
                "installed": installed,
                # A world exists once the server has run; a new server can't be "overdue" for a backup.
                "has_world": os.path.isdir(os.path.join(full, "Server", "universe")),
                "version": version,
                "patchline": patchline,
                "game_port": game_port,
                "webserver_port": webserver_port,
                "last_backup_created": last_backup_created,
            }
        )

    return instances


def _folder_exists(root: str, name: str) -> bool:
    """A name that can never be a server folder (separators, "..", a drive) doesn't exist."""
    try:
        return os.path.isdir(_resolve_instance_path(root, name))
    except ValueError:
        return False


def missing_instances() -> dict:
    """Names the manager remembers (instance_order) whose folder is gone.

    Read-only, and takes no lock: a dead network drive can make isdir slow, and that must
    not stall other settings readers. Only instance_order counts: instance_ports keeps
    stale names from old versions and would give false positives. A name that can never
    be a server folder (path separators, "..", a drive) counts as missing without
    touching the disk.
    """
    root = settings.get_root_dir()
    if not root:
        return {"root_dir": "", "root_exists": False, "missing": []}
    if not os.path.isdir(root):
        return {"root_dir": root, "root_exists": False, "missing": []}
    ignored = set(settings.get_ignored_instances())
    missing: list[str] = []
    for name in settings.get_instance_order():
        if name in ignored or name in missing:
            continue
        if not _folder_exists(root, name):
            missing.append(name)
    return {"root_dir": root, "root_exists": True, "missing": missing}


def forget_missing_instances(names: list[str]) -> dict:
    """Remove missing servers from the manager's list. Never touches the disk.

    Only instance_order (and active_instance, if it is one of them) changes. Ports, server
    settings and backup schedules are kept, so switching the root folder back and forth
    loses nothing. The slow folder scan runs first, without the lock; the write then
    re-checks the root and each candidate folder under the settings lock, so a name whose
    folder exists at that moment is kept.
    """
    wanted = set(names)
    candidates = wanted & set(missing_instances()["missing"])
    if candidates:
        with settings._lock:
            root = settings.get_root_dir()
            # A root that vanished since the scan would make every name look missing.
            if root and os.path.isdir(root):
                forget = {n for n in candidates if not _folder_exists(root, n)}
                if forget:
                    settings.set_instance_order(
                        [n for n in settings.get_instance_order() if n not in forget]
                    )
                    if settings.get_active_instance() in forget:
                        settings.set_active_instance("")
    return missing_instances()


def reorder_instances(names: list[str]) -> None:
    """Update the display order of instances."""
    root = settings.get_root_dir()
    if not root or not os.path.isdir(root):
        raise ValueError("Root directory not configured")
    valid = set(
        n
        for n in os.listdir(root)
        if os.path.isdir(os.path.join(root, n)) and not n.startswith(".")
    )
    valid -= set(settings.get_ignored_instances())
    for n in names:
        _validate_instance_name(n)
        if n not in valid:
            raise ValueError(f"Instance '{n}' not found")
    # Names the caller did not send (servers whose folder is missing, or present ones the UI did
    # not list) keep their place in instance_order after the submitted ones, so a drag cannot
    # silently forget a missing server. Under the settings lock so it cannot race forget/create.
    with settings._lock:
        submitted = list(dict.fromkeys(names))
        kept = [n for n in settings.get_instance_order() if n not in set(submitted)]
        settings.set_instance_order(submitted + list(dict.fromkeys(kept)))


def _ensure_instance_stopped(name: str) -> None:
    """Raise if this instance's server process is running."""
    from services import server as server_svc

    if server_svc.is_instance_running(name):
        raise ValueError(
            f"The server for '{name}' is running. Stop it before modifying this instance."
        )
    if server_svc.is_stopping_elsewhere(name):
        raise ValueError(server_svc.STOPPING_ELSEWHERE_MESSAGE)


def create_instance(name: str) -> dict:
    """Create a new empty instance subfolder."""
    root = settings.get_root_dir()
    if not root:
        raise ValueError("Root directory not configured")

    name = _sanitize_folder_name(name)
    _validate_instance_name(name)
    dest = os.path.join(root, name)
    if os.path.exists(dest):
        raise ValueError(f"Instance '{name}' already exists")

    os.makedirs(dest, exist_ok=True)
    order = settings.get_instance_order()
    if name not in order:
        order = order + [name]
        settings.set_instance_order(order)
    return {"name": name}


def import_instance(name: str, source_path: str) -> dict:
    """Add an existing server to the manager. Copies only if source is outside root."""
    root = settings.get_root_dir()
    if not root:
        raise ValueError("Root directory not configured")

    name = _sanitize_folder_name(name)
    root_abs = os.path.abspath(root)
    source_abs = os.path.abspath(source_path)

    if not os.path.isdir(source_abs):
        raise ValueError("Source path is not a directory")

    # Validate that the folder is a Hytale server instance (the folder containing Assets.zip)
    assets_zip = os.path.join(source_abs, "Assets.zip")
    server_dir = os.path.join(source_abs, "Server")
    jar_path = os.path.join(server_dir, "HytaleServer.jar")

    if not os.path.isfile(assets_zip):
        raise ValueError(
            "Selected folder is not a valid Hytale server. It must be the folder containing Assets.zip."
        )
    if not os.path.isdir(server_dir):
        raise ValueError(
            "Selected folder is not a valid Hytale server. It must contain a Server/ subfolder."
        )
    if not os.path.isfile(jar_path):
        raise ValueError(
            "Selected folder is not a valid Hytale server. Server/ must contain HytaleServer.jar."
        )

    dest = os.path.join(root_abs, name)

    # Already in the right place (inside root)? Just register / restore, no copy
    try:
        source_rel = os.path.relpath(source_abs, root_abs)
    except ValueError:
        source_rel = None  # different drives on Windows
    if source_rel and not source_rel.startswith("..") and os.path.sep not in source_rel:
        path_name = source_rel
        if path_name and path_name.lower() == name.lower():
            settings.remove_ignored_instance(path_name)
            if path_name not in settings.get_instance_order():
                order = settings.get_instance_order() + [path_name]
                settings.set_instance_order(order)
            return {"name": path_name, "copied": False}
    elif os.path.normpath(source_abs) == os.path.normpath(dest):
        settings.remove_ignored_instance(name)
        if name not in settings.get_instance_order():
            order = settings.get_instance_order() + [name]
            settings.set_instance_order(order)
        return {"name": name, "copied": False}

    # Different location – copy to root
    if os.path.exists(dest):
        raise ValueError(f"Instance '{name}' already exists")

    # Refuse to copy a folder into itself (source is the root or an ancestor
    # of it) – copytree would recurse into the destination until the disk fills.
    if root_abs == source_abs or root_abs.startswith(source_abs + os.sep):
        raise ValueError(
            "Source folder contains the servers root folder. "
            "Choose the specific server folder (the one containing Assets.zip)."
        )

    shutil.copytree(source_abs, dest)
    if name not in settings.get_instance_order():
        order = settings.get_instance_order() + [name]
        settings.set_instance_order(order)
    return {"name": name, "copied": True}


def delete_instance(name: str, delete_files: bool = True) -> None:
    """Remove instance from manager. If delete_files=True, also delete folder from disk."""
    root = settings.get_root_dir()
    if not root:
        raise ValueError("Root directory not configured")

    dest = _resolve_instance_path(root, name)
    if not os.path.isdir(dest):
        raise ValueError(f"Instance '{name}' not found")

    from services import autorestart
    from services import server as server_svc

    # Refuses while a scheduled backup or restore works on this instance.
    with server_svc.instance_operation(name, "delete"):
        # No crash restart may start it while it goes, also for a crash
        # reported only after this check (the hold outlives forget()).
        autorestart.hold_checked(name, "delete", lambda: _ensure_instance_stopped(name))

        if settings.get_active_instance() == name:
            settings.set_active_instance("")

        if delete_files:
            autorestart.forget(name)
            shutil.rmtree(dest)
            order = [n for n in settings.get_instance_order() if n != name]
            settings.set_instance_order(order)
            settings.purge_instance_data(name)
            from services import backup_schedule

            backup_schedule.purge_state(name)
        else:
            settings.add_ignored_instance(name)


def rename_instance(old_name: str, new_name: str) -> dict:
    """Rename an instance subfolder."""
    root = settings.get_root_dir()
    if not root:
        raise ValueError("Root directory not configured")

    new_name = _sanitize_folder_name(new_name)
    _validate_instance_name(new_name)
    old = _resolve_instance_path(root, old_name)
    new_path = os.path.abspath(os.path.join(root, new_name))
    if not new_path.startswith(os.path.abspath(root) + os.sep):
        raise ValueError("Invalid instance name")

    if not os.path.isdir(old):
        raise ValueError(f"Instance '{old_name}' not found")
    if os.path.exists(new_path):
        raise ValueError(f"Instance '{new_name}' already exists")

    from services import autorestart, backup_schedule
    from services import server as server_svc

    # Refuses while a scheduled backup or restore works on this instance.
    with server_svc.instance_operation(old_name, "rename"):
        # No crash restart may start it mid-rename (see delete_instance).
        autorestart.hold_checked(old_name, "rename", lambda: _ensure_instance_stopped(old_name))

        os.rename(old, new_path)
        settings.rename_instance_data(old_name, new_name)
        backup_schedule.rename_state(old_name, new_name)
        autorestart.forget(old_name)

    # Update active if it was the renamed one
    if settings.get_active_instance() == old_name:
        settings.set_active_instance(new_name)

    # Remove old name from ignored list if present (renamed folder is now visible)
    settings.remove_ignored_instance(old_name)

    # Update instance order
    order = settings.get_instance_order()
    if old_name in order:
        settings.set_instance_order([new_name if n == old_name else n for n in order])

    return {"name": new_name}
