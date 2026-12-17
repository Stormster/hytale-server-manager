"""Detect whether a folder sits inside a cloud-synced folder (OneDrive, Dropbox, ...).

Syncing a live server folder can corrupt worlds and backups, so the UI warns about it.
Pure string logic: nothing here touches the disk, so a path that doesn't exist yet works.
"""

import ntpath
import os
import posixpath
import sys
from collections.abc import Mapping
from typing import Optional

# Env vars that hold the OneDrive folders on Windows (personal, consumer, business).
_WINDOWS_ENV_VARS = (
    ("OneDrive", "OneDrive"),
    ("OneDriveConsumer", "OneDrive"),
    ("OneDriveCommercial", "OneDrive"),
)

# Folder names that mark a synced folder, lower-case, with the provider shown to the user.
_WINDOWS_COMPONENTS = {
    "dropbox": "Dropbox",
    "google drive": "Google Drive",
    "my drive": "Google Drive",
    "iclouddrive": "iCloud Drive",
}
_LINUX_COMPONENTS = {
    "dropbox": "Dropbox",
    "onedrive": "OneDrive",
    "google drive": "Google Drive",
    "pclouddrive": "pCloud",
}


def _split(path: str, mod) -> list[str]:
    drive, rest = mod.splitdrive(mod.normpath(path))
    parts = [p.lower() for p in rest.replace("\\", "/").split("/") if p]
    return [drive.lower(), *parts] if drive else parts


def _parts(path: str) -> list[str]:
    return [p for p in path.replace("\\", "/").split("/") if p]


def _mac_provider(parts: list[str]) -> Optional[str]:
    """macOS: ~/Library/CloudStorage/<Provider>-<account> and iCloud Drive's folder."""
    lower = [p.lower() for p in parts]
    for i in range(len(lower) - 1):
        if lower[i] != "library":
            continue
        nxt = lower[i + 1]
        if (
            nxt == "mobile documents"
            and i + 2 < len(lower)
            and lower[i + 2] == "com~apple~clouddocs"
        ):
            return "iCloud Drive"
        if nxt == "cloudstorage":
            if i + 2 >= len(parts):
                return "cloud storage"
            prefix = parts[i + 2].split("-", 1)[0]
            names = {
                "onedrive": "OneDrive",
                "googledrive": "Google Drive",
                "dropbox": "Dropbox",
                "box": "Box",
                "pcloud": "pCloud",
                "icloud": "iCloud Drive",
            }
            return names.get(prefix.lower(), prefix or "cloud storage")
    return None


def detect_cloud_sync(
    path: str,
    *,
    platform: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> Optional[str]:
    """Return the sync provider name when *path* is inside a synced folder, else None."""
    if not path or not path.strip():
        return None
    platform = platform or sys.platform
    env = os.environ if env is None else env
    mac = _mac_provider(_parts(path)) if platform == "darwin" else None
    if mac:
        return mac
    windows = platform == "win32"
    mod = ntpath if windows else posixpath
    parts = _split(path, mod)

    if windows:
        for var, provider in _WINDOWS_ENV_VARS:
            base = (env.get(var) or "").strip()
            if not base:
                continue
            base_parts = _split(base, mod)
            if base_parts and parts[: len(base_parts)] == base_parts:
                return provider
        components = _WINDOWS_COMPONENTS
    else:
        components = _LINUX_COMPONENTS

    for part in parts:
        if part in components:
            return components[part]
        # "OneDrive - Company" style business folders
        if windows and part.startswith("onedrive - "):
            return "OneDrive"
    return None
