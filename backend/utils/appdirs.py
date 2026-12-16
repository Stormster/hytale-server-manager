"""
Where the app keeps its own data (settings, addons, running-server registry,
downloader). One place so every module agrees.

  - HSM_DATA_DIR set (Docker / headless): everything lives under that folder.
  - Windows: %APPDATA%\\HytaleServerManager (unchanged).
  - Linux: settings in $XDG_CONFIG_HOME (default ~/.config)/HytaleServerManager,
    addons, registry and downloader in $XDG_DATA_HOME (default ~/.local/share)/HytaleServerManager.
    Earlier versions used ~/HytaleServerManager (or $APPDATA/HytaleServerManager when
    APPDATA was set) on Linux; an entry that already exists there keeps being used
    (nothing is moved).
  - Anything else (macOS): ~/HytaleServerManager, as before.

This module has ZERO project imports: services.settings imports it.
"""

import os
import sys
from collections.abc import Mapping
from typing import Optional

APP_DIR_NAME = "HytaleServerManager"
DATA_DIR_ENV = "HSM_DATA_DIR"

_legacy_logged = False


def _env(environ: Optional[Mapping[str, str]]) -> Mapping[str, str]:
    return os.environ if environ is None else environ


def legacy_dir(home: Optional[str] = None) -> str:
    """The pre-XDG folder, ~/HytaleServerManager."""
    return os.path.join(os.path.expanduser("~") if home is None else home, APP_DIR_NAME)


def _override(environ: Mapping[str, str]) -> str:
    return (environ.get(DATA_DIR_ENV) or "").strip()


def _xdg(environ: Mapping[str, str], var: str, default_rel: tuple[str, ...], home: str) -> str:
    base = (environ.get(var) or "").strip()
    # The XDG spec says relative values must be ignored.
    if not base or not os.path.isabs(base):
        base = os.path.join(home, *default_rel)
    return os.path.join(base, APP_DIR_NAME)


def _log_legacy_once(path: str) -> None:
    global _legacy_logged
    if _legacy_logged:
        return
    _legacy_logged = True
    print(
        f"[appdirs] Using existing data in {path} (the previous location). "
        f"New installs use XDG folders; set {DATA_DIR_ENV} to choose another.",
        file=sys.stderr,
        flush=True,
    )


def _resolve(
    kind: str,
    name: str,
    platform: Optional[str],
    environ: Optional[Mapping[str, str]],
    home: Optional[str],
) -> str:
    platform = sys.platform if platform is None else platform
    env = _env(environ)
    home = os.path.expanduser("~") if home is None else home

    override = _override(env)
    if override:
        return override
    if platform == "win32":
        return os.path.join(env.get("APPDATA") or home, APP_DIR_NAME)
    if not platform.startswith("linux"):
        return legacy_dir(home)

    # Older versions used $APPDATA/HytaleServerManager when APPDATA was set (rare on
    # Linux, e.g. Wine setups), else ~/HytaleServerManager. Keep what exists.
    legacy_dirs = []
    if env.get("APPDATA"):
        legacy_dirs.append(os.path.join(env["APPDATA"], APP_DIR_NAME))
    legacy_dirs.append(legacy_dir(home))
    if name:
        for legacy in legacy_dirs:
            if os.path.exists(os.path.join(legacy, name)):
                _log_legacy_once(legacy)
                return legacy
    if kind == "config":
        return _xdg(env, "XDG_CONFIG_HOME", (".config",), home)
    return _xdg(env, "XDG_DATA_HOME", (".local", "share"), home)


def config_dir(name: str = "settings.json", *, platform=None, environ=None, home=None) -> str:
    """Folder that holds *name* (default settings.json)."""
    return _resolve("config", name, platform, environ, home)


def data_dir(name: str = "", *, platform=None, environ=None, home=None) -> str:
    """Folder that holds *name* (addons, running_servers.json, downloader)."""
    return _resolve("data", name, platform, environ, home)


def addons_dir(*, platform=None, environ=None, home=None) -> str:
    return os.path.join(data_dir("addons", platform=platform, environ=environ, home=home), "addons")


def registry_dir(*, platform=None, environ=None, home=None) -> str:
    return data_dir("running_servers.json", platform=platform, environ=environ, home=home)


def downloader_dir(*, platform=None, environ=None, home=None) -> str:
    return os.path.join(
        data_dir("downloader", platform=platform, environ=environ, home=home), "downloader"
    )


def known_roots() -> list[str]:
    """Every app-data folder open-path may reveal (deduplicated)."""
    roots = [config_dir(), data_dir(), addons_dir(), downloader_dir(), registry_dir()]
    return list(dict.fromkeys(roots))
