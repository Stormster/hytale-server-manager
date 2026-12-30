"""
Info API routes – manager metadata, Java status, manager update check, downloader fetch.
"""

import asyncio
import json as _json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from config import GITHUB_REPO, MANAGER_VERSION, REPORT_URL, is_remote_enabled
from services import downloader as dl
from services import github as gh
from utils.java import REQUIRED_JAVA_MAJOR, get_java_status
from utils.process import child_env

router = APIRouter()
_ADDON_UPDATE_CACHE_TTL_S = 300
_addon_update_cache: dict | None = None
_addon_update_cached_at = 0.0


def invalidate_experimental_addon_update_cache() -> None:
    """Clear cached /api/info addon update snapshot (e.g. after install or uninstall)."""
    global _addon_update_cache, _addon_update_cached_at
    _addon_update_cache = None
    _addon_update_cached_at = 0.0


def _is_addon_file_installed() -> bool:
    """True if experimental_addon.whl or .pyz exists in addons/."""
    try:
        from plugin_loader import get_addons_dir

        addons_dir = Path(get_addons_dir())
        return (addons_dir / "experimental_addon.whl").is_file() or (
            addons_dir / "experimental_addon.pyz"
        ).is_file()
    except Exception:
        return False


def _get_experimental_addon_update_snapshot() -> dict:
    """
    Lightweight cached snapshot from site addon update check.
    Uses saved license key; never raises from /api/info.
    """
    global _addon_update_cache, _addon_update_cached_at
    now = time.time()
    if _addon_update_cache and (now - _addon_update_cached_at) < _ADDON_UPDATE_CACHE_TTL_S:
        return _addon_update_cache

    snapshot = {
        "experimental_addon_update_checked_at": int(now),
        "experimental_addon_latest_version": None,
        "experimental_addon_current_version": None,
        "experimental_addon_update_available": False,
        "experimental_addon_update_reason": None,
        "experimental_addon_update_error": None,
    }

    try:
        from plugin_loader import get_installed_experimental_addon_version
        from services import settings

        key = settings.get_experimental_addon_license_key().strip()
        if not key:
            snapshot["experimental_addon_update_reason"] = "no_license_key"
            _addon_update_cache = snapshot
            _addon_update_cached_at = now
            return snapshot

        from fastapi import HTTPException

        from services.hytalemanager_client import request_site_json
        from services.pro_license import license_headers

        current_v = get_installed_experimental_addon_version() or ""
        try:
            data = request_site_json(
                "/api/addon/update/check",
                params={
                    "plugin_id": "experimental_addon",
                    "channel": "stable",
                    "app_version": MANAGER_VERSION,
                    "current_version": current_v,
                },
                headers=license_headers(key),
                timeout=8,
            )
            snapshot["experimental_addon_latest_version"] = data.get("latest_version")
            snapshot["experimental_addon_update_available"] = bool(data.get("update_available"))
            snapshot["experimental_addon_update_reason"] = data.get("reason")
            snapshot["experimental_addon_current_version"] = data.get("current_version") or (
                current_v or None
            )
        except HTTPException as e:
            snapshot["experimental_addon_update_error"] = str(e.detail)
            snapshot["experimental_addon_update_reason"] = "check_failed"
    except Exception as e:
        snapshot["experimental_addon_update_reason"] = "check_failed"
        snapshot["experimental_addon_update_error"] = str(e)

    _addon_update_cache = snapshot
    _addon_update_cached_at = now
    return snapshot


@router.get("/info")
def info(refresh_java: bool = False):
    java = get_java_status(refresh=refresh_java)
    # A rejected update check may disable Pro during this request.
    addon_update = _get_experimental_addon_update_snapshot()
    try:
        from plugin_loader import experimental_addon_features, experimental_addon_loaded
    except ImportError:
        experimental_addon_loaded = False
        experimental_addon_features = []
    try:
        from services import settings

        feature_flags = settings.get_experimental_addon_feature_flags()
    except Exception:
        feature_flags = {}
    addon_installed = _is_addon_file_installed()
    try:
        from plugin_loader import get_installed_experimental_addon_version

        addon_disk_version = get_installed_experimental_addon_version()
    except Exception:
        addon_disk_version = None
    return {
        "manager_version": MANAGER_VERSION,
        "java_ok": java["ok"],
        # Display text: "Java 25.0.1 (path)", "Java 25+ required, found 21 (path)" or "not found".
        "java_version": java["message"],
        "java_path": java["path"],
        "java_major": java["major"],
        "java_required_major": REQUIRED_JAVA_MAJOR,
        "has_downloader": dl.has_downloader(),
        "github_repo": GITHUB_REPO,
        "report_url": REPORT_URL,
        "experimental_addon_loaded": experimental_addon_loaded,
        "experimental_addon_installed": addon_installed,
        "experimental_addon_installed_version": addon_disk_version,
        "experimental_addon_features": experimental_addon_features,
        "experimental_addon_feature_flags": feature_flags,
        **addon_update,
        "platform": sys.platform,
        "remote_enabled": is_remote_enabled(),
    }


def _get_local_ip() -> str | None:
    """Get the machine's local IPv4 address (for port forwarding)."""
    try:
        import socket

        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return None


@router.get("/info/local-ip")
def local_ip():
    """Return the machine's local IPv4 address (for port forwarding)."""
    ip = _get_local_ip()
    return {"ip": ip, "ok": ip is not None}


@router.get("/info/public-ip")
def public_ip():
    """Fetch the machine's public IPv4 address (for server connection strings)."""
    try:
        with urllib.request.urlopen("https://api.ipify.org?format=json", timeout=5) as r:
            data = _json.loads(r.read().decode())
            return {"ip": data.get("ip", ""), "ok": True}
    except Exception as e:
        return {"ip": None, "ok": False, "error": str(e)}


@router.get("/info/manager-update")
def manager_update():
    """Check GitHub for a newer manager release (synchronous)."""
    return gh.check_manager_update_sync()


@router.post("/info/fetch-downloader")
async def fetch_downloader():
    """Download the Hytale downloader executable. Returns SSE stream of status and result."""

    async def generate():
        queue = asyncio.Queue()
        loop = asyncio.get_running_loop()

        def on_status(msg: str):
            loop.call_soon_threadsafe(queue.put_nowait, ("status", {"message": msg}))

        def on_done(ok: bool, msg: str):
            loop.call_soon_threadsafe(queue.put_nowait, ("done", {"ok": ok, "message": msg}))

        dl.fetch_downloader(on_status=on_status, on_done=on_done)

        while True:
            try:
                event_type, data = await asyncio.wait_for(queue.get(), timeout=90)
                yield f"event: {event_type}\ndata: {_json.dumps(data)}\n\n"
                if event_type == "done":
                    break
            except TimeoutError:
                yield "event: ping\ndata: {}\n\n"

    return StreamingResponse(generate(), media_type="text/event-stream")


class OpenPathRequest(BaseModel):
    path: str


def _open_path_roots() -> list[str]:
    """Folders open-path may show: the servers root and the app's own data
    (settings dir, which holds addons in installed builds, plus the dev addons dir)."""
    from plugin_loader import get_addons_dir
    from services import settings as app_settings
    from utils import appdirs

    roots = [app_settings.get_root_dir(), app_settings._SETTINGS_DIR, *appdirs.known_roots()]
    try:
        roots.append(str(get_addons_dir()))
    except Exception:
        pass
    return [r for r in dict.fromkeys(roots) if r]


def _resolve(path: str) -> str:
    """Absolute path with symlinks and junctions resolved."""
    return os.path.realpath(os.path.abspath(path))


def _is_under_known_root(resolved: str) -> bool:
    """True when *resolved* (from _resolve) is one of the roots or inside one.
    Links are resolved on both sides first, so a link can't point outside."""
    path = os.path.normcase(resolved)
    for root in _open_path_roots():
        root = os.path.normcase(_resolve(root))
        try:
            if os.path.commonpath([path, root]) == root:
                return True
        except ValueError:
            continue  # different drives on Windows
    return False


def _reveal_command(path: str, is_dir: bool, platform: str):
    """Command that shows *path* in the file manager without running it.

    A directory opens; a file is only selected in its folder (or its folder
    opens), because opening a file runs its handler, and an .exe would execute.
    On macOS everything is revealed in Finder, since app bundles are directories.
    Returns a list (argv) or, for Explorer's /select, a raw command line.
    """
    if platform == "win32":
        if is_dir:
            # explorer.exe brings the window to the foreground (os.startfile often opens behind)
            return ["explorer", path]
        # Explorer parses /select itself; list2cmdline quoting would break it.
        return f'explorer /select,"{path}"'
    if platform == "darwin":
        # Always reveal: .app bundles are directories, and `open <dir>` launches them.
        return ["open", "-R", path]
    return ["xdg-open", path if is_dir else os.path.dirname(path)]


@router.post("/info/open-path")
def open_path(body: OpenPathRequest):
    """Show a folder (or select a file in its folder) in the system file manager.

    Only paths under the servers root or the app's data folders are accepted,
    and files are never opened, so this can't be used to launch programs.
    """
    raw = body.path.strip()
    if not raw:
        return JSONResponse({"ok": False, "error": "Path is required"}, status_code=400)
    path = _resolve(raw)
    if not _is_under_known_root(path):
        return JSONResponse(
            {"ok": False, "error": "Path is outside the servers folder and app data folders"},
            status_code=403,
        )
    if not os.path.exists(path):
        return JSONResponse({"ok": False, "error": "Path does not exist"}, status_code=400)
    cmd = _reveal_command(path, os.path.isdir(path), sys.platform)
    try:
        if sys.platform == "win32":
            subprocess.Popen(cmd, shell=False, env=child_env())
        else:
            subprocess.run(cmd, check=True, env=child_env())
        return {"ok": True}
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=500)
