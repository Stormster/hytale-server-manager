"""
Persistent application settings stored in settings.json: %APPDATA%\\HytaleServerManager on
Windows, $XDG_CONFIG_HOME/HytaleServerManager on Linux (see utils/appdirs.py),
or $HSM_DATA_DIR when set.

This module imports only utils.appdirs (itself import-free) to avoid circular
dependencies (paths.py imports from here).
"""

import json
import os
import sys
import tempfile
import threading
from typing import Optional

from utils import appdirs

_SETTINGS_DIR = appdirs.config_dir("settings.json")
_SETTINGS_FILE = os.path.join(_SETTINGS_DIR, "settings.json")

_SETTINGS_SCHEMA_VERSION = 1

_cache: dict | None = None
_migrated: bool = False
# Guards _cache and settings.json against concurrent request/updater threads.
_lock = threading.RLock()


def _migrate_settings(data: dict) -> tuple[dict, bool]:
    """Apply one-time migrations. Returns (data, changed)."""
    changed = False

    if data.get("settings_schema_version") != _SETTINGS_SCHEMA_VERSION:
        data["settings_schema_version"] = _SETTINGS_SCHEMA_VERSION
        changed = True

    legacy_key = (data.get("pro_license_key") or "").strip()
    current_key = (data.get("experimental_addon_license_key") or "").strip()
    if legacy_key and not current_key:
        data["experimental_addon_license_key"] = legacy_key
        changed = True
    if "pro_license_key" in data:
        del data["pro_license_key"]
        changed = True

    remote_enabled = os.environ.get("HSM_ENABLE_REMOTE", "").strip() == "1"
    if "active_connection" in data:
        del data["active_connection"]
        changed = True
    if not remote_enabled and "remote_connections" in data:
        del data["remote_connections"]
        changed = True

    return data, changed


def _read_settings_file() -> dict:
    """Read settings.json. A corrupt file is moved aside and treated as empty
    so one bad write can't permanently break the whole app."""
    if not os.path.isfile(_SETTINGS_FILE):
        return {}
    try:
        with open(_SETTINGS_FILE, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        corrupt = _SETTINGS_FILE + ".corrupt"
        try:
            os.replace(_SETTINGS_FILE, corrupt)
        except OSError:
            corrupt = "(could not move aside)"
        print(
            f"[settings] settings.json is corrupt ({exc}); starting fresh. "
            f"Previous file saved as {corrupt}",
            file=sys.stderr,
            flush=True,
        )
        return {}


def _load() -> dict:
    global _cache, _migrated
    with _lock:
        data = _read_settings_file()
        data, changed = _migrate_settings(data)
        if changed and not _migrated:
            _save(data)
            _migrated = True
        _cache = data
        return _cache


def _save(data: dict) -> None:
    global _cache
    with _lock:
        os.makedirs(_SETTINGS_DIR, exist_ok=True)
        # Atomic write: temp file + fsync + rename, so a crash mid-write can
        # never truncate settings.json (it holds root_dir, ports, license).
        fd, tmp = tempfile.mkstemp(dir=_SETTINGS_DIR, prefix="settings.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, _SETTINGS_FILE)
        except BaseException:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise
        _cache = data


def load() -> dict:
    with _lock:
        if _cache is None:
            return _load()
        return _cache


def get_all() -> dict:
    """Return a copy of all settings."""
    return dict(load())


# -- Onboarding ---------------------------------------------------------------


def has_completed_onboarding() -> bool:
    """True if user has completed the first-time setup (chosen servers folder)."""
    return bool(load().get("onboarding_completed"))


def set_onboarding_completed() -> None:
    s = load()
    s["onboarding_completed"] = True
    _save(s)


# -- Root directory -----------------------------------------------------------


def get_root_dir() -> str:
    """Return the root servers folder, or empty string if not configured."""
    return load().get("root_dir", "")


def set_root_dir(path: str) -> None:
    s = load()
    s["root_dir"] = os.path.abspath(path)
    s["onboarding_completed"] = True
    _save(s)


# -- Ignored instances ---------------------------------------------------------
# Instance names to hide from the manager (removed without deleting files)


def get_ignored_instances() -> list[str]:
    """Return list of instance names hidden from the manager."""
    return list(load().get("ignored_instances", []))


def add_ignored_instance(name: str) -> None:
    """Hide an instance from the manager (files stay on disk)."""
    s = load()
    ignored = list(s.get("ignored_instances", []))
    if name not in ignored:
        ignored.append(name)
        s["ignored_instances"] = ignored
        _save(s)


def remove_ignored_instance(name: str) -> None:
    """Show an instance in the manager again."""
    s = load()
    ignored = [x for x in s.get("ignored_instances", []) if x != name]
    s["ignored_instances"] = ignored
    _save(s)


# -- Instance order -----------------------------------------------------------


def get_instance_order() -> list[str]:
    """Return ordered list of instance names for display order."""
    return list(load().get("instance_order", []))


def set_instance_order(names: list[str]) -> None:
    """Set the display order of instances."""
    s = load()
    s["instance_order"] = names
    _save(s)


# -- Active instance ----------------------------------------------------------


def get_active_instance() -> str:
    """Return the name of the active server instance, or empty string."""
    return load().get("active_instance", "")


def _validate_instance_name_for_settings(name: str) -> None:
    """Reject names that would escape the root folder when joined onto it.
    Every resolve_instance() path is built from active_instance, so a poisoned
    value here would redirect rmtree/copytree targets outside the root."""
    if ".." in name or "/" in name or "\\" in name:
        raise ValueError("Invalid instance name")
    if os.path.isabs(name) or (len(name) >= 2 and name[1] == ":"):
        raise ValueError("Invalid instance name")


def set_active_instance(name: str) -> None:
    if name:
        _validate_instance_name_for_settings(name)
    s = load()
    s["active_instance"] = name
    _save(s)


def get_active_instance_dir() -> str:
    """Return the absolute path to the active instance folder, or empty string."""
    root = get_root_dir()
    inst = get_active_instance()
    if root and inst:
        return os.path.join(root, inst)
    return ""


# -- Instance ports (game + Nitrado webserver, Nitrado = game + 100) ----------


def get_instance_ports() -> dict:
    """Return {instance_name: {"game": int, "webserver": int}}."""
    return dict(load().get("instance_ports", {}))


def get_instance_port(instance_name: str) -> tuple[int | None, int | None]:
    """Return (game_port, webserver_port) for instance, or (None, None)."""
    ports = get_instance_ports()
    p = ports.get(instance_name)
    if p and isinstance(p, dict):
        g = p.get("game")
        w = p.get("webserver")
        if isinstance(g, int) and isinstance(w, int):
            return (g, w)
    return (None, None)


def set_instance_port(instance_name: str, game_port: int, webserver_port: int) -> None:
    """Store ports for an instance."""
    s = load()
    ports = dict(s.get("instance_ports", {}))
    ports[instance_name] = {"game": game_port, "webserver": webserver_port}
    s["instance_ports"] = ports
    _save(s)


# -- Pro addon license ------------------------------------


def get_experimental_addon_license_key() -> str:
    """Return the Pro addon license key, or empty string.
    When HSM_DEV_ADDON is set (tauri:dev:addons), returns HSM_DEV_LICENSE_KEY so the app acts as if licensed.
    Set HSM_DEV_LICENSE_KEY in your environment (e.g. .env) — never commit the key."""
    from plugin_loader import dev_addon_env_value  # lazy: plugin_loader imports this module

    if dev_addon_env_value():  # None in a built app
        return (os.environ.get("HSM_DEV_LICENSE_KEY") or "").strip()
    s = load()
    return s.get("experimental_addon_license_key", "")


def set_experimental_addon_license_key(key: str) -> None:
    """Store the Experimental addon license key. Restart app for addon to pick it up."""
    from services import pro_license

    s = load()
    previous = (s.get("experimental_addon_license_key") or "").strip()
    s["experimental_addon_license_key"] = (key or "").strip()
    s.pop("pro_license_key", None)
    _save(s)
    if previous and previous != key.strip() and pro_license.on_rejected:
        pro_license.on_rejected(previous)


def get_experimental_addon_feature_flags() -> dict:
    """Return per-feature flags: { feature_id: bool }. Unset = enabled by default."""
    return dict(load().get("experimental_addon_feature_flags", {}))


def set_experimental_addon_feature_flags(flags: dict) -> None:
    """Store per-feature flags. Only stored keys are overrides; omit key = default on."""
    s = load()
    s["experimental_addon_feature_flags"] = {k: bool(v) for k, v in (flags or {}).items()}
    _save(s)


# -- Background & startup (desktop app behaviour) ------------------------------
# Read by the frontend (src/components/AppLifecycleProvider.tsx and
# src/components/DesktopNotifications.tsx); the backend only stores them.
#   close_to_tray: the window's close button hides the app to the tray.
#   desktop_notifications: crash and auto-restart notifications.
#   tray_hint_shown: the one-time "still running in the tray" notice was shown.

APP_FLAG_DEFAULTS: dict[str, bool] = {
    "close_to_tray": True,
    "desktop_notifications": True,
    "tray_hint_shown": False,
}


def get_app_flags() -> dict[str, bool]:
    """The effective value of every app flag (stored, or its default)."""
    s = load()
    out: dict[str, bool] = {}
    for key, default in APP_FLAG_DEFAULTS.items():
        value = s.get(key)
        out[key] = value if isinstance(value, bool) else default
    return out


def set_app_flags(values: dict) -> None:
    """Store app flags. Unknown keys and non-boolean values are ignored."""
    updates = {
        k: v for k, v in (values or {}).items() if k in APP_FLAG_DEFAULTS and isinstance(v, bool)
    }
    if not updates:
        return
    with _lock:
        s = load()
        s.update(updates)
        _save(s)


# -- Instance server settings (RAM limits, startup args) ---------------------------------

STOP_TIMEOUT_MIN_SECONDS = 10.0
STOP_TIMEOUT_MAX_SECONDS = 600.0


def clamp_stop_timeout(value) -> Optional[float]:
    """A configured graceful stop timeout in seconds, clamped to
    [STOP_TIMEOUT_MIN_SECONDS, STOP_TIMEOUT_MAX_SECONDS].
    None when unset or not a number (the default in services/server.py applies)."""
    if value is None or isinstance(value, bool):
        return None
    try:
        seconds = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if seconds != seconds:  # NaN
        return None
    return min(STOP_TIMEOUT_MAX_SECONDS, max(STOP_TIMEOUT_MIN_SECONDS, seconds))


def get_instance_server_settings() -> dict:
    """Return { instance_name: { ram_min_gb?, ram_max_gb?, startup_args?, stop_timeout_seconds?,
    auto_restart?, start_on_launch? } }."""
    return dict(load().get("instance_server_settings", {}))


def get_instance_server_settings_for(instance_name: str) -> dict:
    """Return server settings for one instance."""
    all_settings = get_instance_server_settings()
    return dict(all_settings.get(instance_name, {}))


def set_instance_server_settings(instance_name: str, data: dict) -> None:
    """Update server settings for an instance. Merges with existing."""
    if not instance_name:
        return
    s = load()
    all_settings = dict(s.get("instance_server_settings", {}))
    current = dict(all_settings.get(instance_name, {}))

    def _parse_gb(v) -> Optional[int]:
        if v is None or v == "":
            return None
        try:
            return int(v)
        except (ValueError, TypeError):
            return None

    if "ram_min_gb" in data:
        current["ram_min_gb"] = _parse_gb(data["ram_min_gb"])
    if "ram_max_gb" in data:
        current["ram_max_gb"] = _parse_gb(data["ram_max_gb"])
    if "startup_args" in data:
        args = data["startup_args"]
        current["startup_args"] = [str(a).strip() for a in (args or []) if str(a).strip()]
    if "stop_timeout_seconds" in data:
        # Graceful stop window (services/server.py); None or "" resets to the default.
        current["stop_timeout_seconds"] = clamp_stop_timeout(data["stop_timeout_seconds"])
    if "auto_restart" in data:
        # Restart after a crash (services/autorestart.py). Unset = on; only a
        # real boolean is stored, anything else resets to the default.
        value = data["auto_restart"]
        if isinstance(value, bool):
            current["auto_restart"] = value
        else:
            current.pop("auto_restart", None)
    if "start_on_launch" in data:
        # "Start when the manager opens" (services/startup_autostart.py).
        # Unset = off; only a real boolean is stored.
        value = data["start_on_launch"]
        if isinstance(value, bool):
            current["start_on_launch"] = value
        else:
            current.pop("start_on_launch", None)

    all_settings[instance_name] = current
    s["instance_server_settings"] = all_settings
    _save(s)


# -- Instance backup settings (schedule, retention, backup before update) ------
# Stored raw here; services/backup_schedule.py validates and applies defaults.

INSTANCE_BACKUP_SETTINGS_KEY = "instance_backup_settings"


def get_instance_backup_settings_raw(instance_name: str) -> dict:
    """The stored backup settings of one instance (unvalidated, may be empty)."""
    all_settings = load().get(INSTANCE_BACKUP_SETTINGS_KEY)
    entry = all_settings.get(instance_name) if isinstance(all_settings, dict) else None
    return dict(entry) if isinstance(entry, dict) else {}


def set_instance_backup_settings_raw(instance_name: str, data: dict) -> None:
    """Replace one instance's backup settings (already validated by the caller)."""
    if not instance_name:
        return
    with _lock:
        s = load()
        current = s.get(INSTANCE_BACKUP_SETTINGS_KEY)
        all_settings = dict(current) if isinstance(current, dict) else {}
        all_settings[instance_name] = dict(data)
        s[INSTANCE_BACKUP_SETTINGS_KEY] = all_settings
        _save(s)


# Per-instance settings carried across a rename and dropped on delete.
_PER_INSTANCE_KEYS = ("instance_ports", "instance_server_settings", INSTANCE_BACKUP_SETTINGS_KEY)


def rename_instance_data(old_name: str, new_name: str) -> None:
    """Carry per-instance settings (ports, RAM limits, startup args, backups) across a rename."""
    s = load()
    changed = False
    for key in _PER_INSTANCE_KEYS:
        entries = dict(s.get(key, {}))
        if old_name in entries:
            entries[new_name] = entries.pop(old_name)
            s[key] = entries
            changed = True
    if changed:
        _save(s)


def purge_instance_data(name: str) -> None:
    """Drop per-instance settings when an instance is deleted, so a future
    instance with the same name doesn't inherit stale ports or RAM limits."""
    s = load()
    changed = False
    for key in _PER_INSTANCE_KEYS:
        entries = dict(s.get(key, {}))
        if name in entries:
            del entries[name]
            s[key] = entries
            changed = True
    if changed:
        _save(s)


# -- Remote server connections (HyRemote plugin) ------------------------------


def get_remote_connections() -> list[dict]:
    raw = load().get("remote_connections", [])
    return list(raw) if isinstance(raw, list) else []


def set_remote_connections(connections: list[dict]) -> None:
    s = load()
    s["remote_connections"] = connections
    _save(s)


def get_remote_connection(connection_id: str) -> dict | None:
    for c in get_remote_connections():
        if c.get("id") == connection_id:
            return c
    return None
