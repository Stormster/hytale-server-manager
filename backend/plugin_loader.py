"""
Load Experimental addon from the addons/ folder.

Scans for experimental_addon.whl or experimental_addon.pyz. If present, imports the addon
and calls register(app, license_key). Experimental addon code is never shipped with the
public build. Pro users install the addon separately.
"""

from __future__ import annotations

import os
import sys
import traceback
import zipfile
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TYPE_CHECKING

from plugin_interface import ExperimentalAddon

if TYPE_CHECKING:
    from fastapi import FastAPI

# Addon candidates (checked in order)
_EXPERIMENTAL_ADDON_NAMES = ("experimental_addon.whl", "experimental_addon.pyz")

# Set by load_experimental_addon; read by /api/info for frontend
experimental_addon_loaded = False
experimental_addon_features: list[str] = []

# Async startup hooks registered by the addon (run from app lifespan)
_startup_hooks: list[Callable[[], Awaitable[None]]] = []


def register_startup_hook(hook: Callable[[], Awaitable[None]]) -> None:
    """Register an async callback to run when the backend lifespan starts."""
    if hook not in _startup_hooks:
        _startup_hooks.append(hook)


async def run_experimental_startup_hooks() -> None:
    """Run addon startup hooks (idempotent hooks expected)."""
    for hook in list(_startup_hooks):
        try:
            await hook()
        except Exception as e:
            print(
                f"[plugin_loader] Experimental addon startup hook failed: {e}\n{traceback.format_exc()}",
                file=sys.stderr,
                flush=True,
            )


def get_addons_dir() -> Path:
    """
    Addons directory: <app data>/addons/ (see utils/appdirs.py: %APPDATA%\\HytaleServerManager
    on Windows, $XDG_DATA_HOME/HytaleServerManager on Linux, an existing legacy
    ~/HytaleServerManager/addons is still used) so the addon persists across
    app updates (user data, not install dir).
    In dev mode: backend/addons/ for easier testing.
    """
    if getattr(sys, "frozen", False):
        from utils import appdirs

        return Path(appdirs.addons_dir())
    return Path(__file__).resolve().parent / "addons"


def _get_addons_dir() -> Path:
    return get_addons_dir()


DEV_ADDON_ENV = "HSM_DEV_ADDON"
_dev_addon_ignored_logged = False


def dev_addon_env_value() -> str | None:
    """HSM_DEV_ADDON (maintainer launcher `tauri:dev:addons`): a wheel path to load,
    with the license check bypassed. Ignored in a built (frozen) app, so an env
    var can't make a shipped build load an arbitrary file without a license."""
    global _dev_addon_ignored_logged
    value = os.environ.get(DEV_ADDON_ENV)
    if not value:
        return None
    if getattr(sys, "frozen", False):
        if not _dev_addon_ignored_logged:
            _dev_addon_ignored_logged = True
            print(
                f"[plugin_loader] {DEV_ADDON_ENV} is set but ignored in a built app.",
                file=sys.stderr,
                flush=True,
            )
        return None
    return value


def _find_experimental_addon(addons_dir: Path) -> Path | None:
    """Return path to experimental_addon.whl or experimental_addon.pyz if present."""
    if not addons_dir.is_dir():
        return None
    for name in _EXPERIMENTAL_ADDON_NAMES:
        p = addons_dir / name
        if p.is_file():
            return p
    return None


def get_experimental_addon_artifact_path() -> Path | None:
    """Resolved .whl/.pyz path (dev env or addons dir), or None."""
    dev_path = dev_addon_env_value()
    if dev_path:
        p = Path(dev_path)
        if p.is_file():
            return p
    addons_dir = _get_addons_dir()
    if addons_dir.is_dir():
        return _find_experimental_addon(addons_dir)
    return None


def _read_distribution_version_from_zip(artifact: Path) -> str | None:
    """Read PEP 566 Version from *.dist-info/METADATA inside a wheel/pyz zip."""
    try:
        with zipfile.ZipFile(artifact, "r") as zf:
            for name in zf.namelist():
                if name.endswith(".dist-info/METADATA"):
                    raw = zf.read(name).decode("utf-8", errors="replace")
                    for line in raw.splitlines():
                        if line.startswith("Version:"):
                            v = line[8:].strip()
                            return v or None
    except Exception:
        return None
    return None


def get_installed_experimental_addon_version() -> str | None:
    """
    Version string of the installed addon artifact (from wheel METADATA), if known.
    hytalemanager.com treats missing current_version as 'update always available'.
    """
    path = get_experimental_addon_artifact_path()
    if path is None or path.suffix.lower() not in (".whl", ".pyz"):
        return None
    return _read_distribution_version_from_zip(path)


def _load_addon_module(addon_path: Path) -> ExperimentalAddon | None:
    """
    Import addon and return ExperimentalAddon instance, or None on failure.

    For .whl and .pyz: both are zip archives. We add the file to sys.path
    and import the top-level package (assumed to be 'experimental_addon').
    """
    try:
        path_str = str(addon_path.resolve())
        if path_str not in sys.path:
            sys.path.insert(0, path_str)

        import experimental_addon as mod  # noqa: F811

        # Find ExperimentalAddon subclass in the module
        for attr in dir(mod):
            try:
                cls = getattr(mod, attr)
                if (
                    isinstance(cls, type)
                    and issubclass(cls, ExperimentalAddon)
                    and cls is not ExperimentalAddon
                ):
                    return cls()
            except TypeError:
                continue
        return None
    except Exception as e:
        print(
            f"[plugin_loader] Failed to import addon from {addon_path}: {e}\n{traceback.format_exc()}",
            file=sys.stderr,
            flush=True,
        )
        return None


def load_experimental_addon(app: FastAPI) -> bool:
    """
    Load and register the Experimental addon if present.

    Returns True if the addon was loaded and registered, False otherwise.
    """
    addon_path = None
    dev_path = dev_addon_env_value()
    if dev_path:
        p = Path(dev_path)
        if p.is_file():
            addon_path = p
    if addon_path is None:
        addons_dir = _get_addons_dir()
        addons_dir.mkdir(parents=True, exist_ok=True)
        addon_path = _find_experimental_addon(addons_dir)
    if addon_path is None:
        return False

    license_key = None
    # When running with tauri:dev:addons (HSM_DEV_ADDON set), auto-enable addon without user license
    if dev_addon_env_value():
        license_key = "dev"
    else:
        try:
            from services import settings

            license_key = settings.get_experimental_addon_license_key().strip() or None
            if license_key == "dev":  # Older wheels accepted this reserved development marker.
                return False
        except Exception as e:
            print(
                f"[plugin_loader] Could not read license key from settings: {e}",
                file=sys.stderr,
                flush=True,
            )

    addon = _load_addon_module(addon_path)
    if addon is None:
        print(
            f"[plugin_loader] Addon module not found or invalid in {addon_path}",
            file=sys.stderr,
            flush=True,
        )
        return False

    global experimental_addon_loaded, experimental_addon_features
    features = addon.register(app, license_key=license_key)
    experimental_addon_features = list(features) if features else []
    experimental_addon_loaded = bool(features)
    return experimental_addon_loaded
