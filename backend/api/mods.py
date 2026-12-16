"""
Mods API – list and toggle mods. Toggling disabled while server is running.
"""

import asyncio
import json as _json
import os
import shutil

from fastapi import APIRouter, File, UploadFile
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from config import SERVER_DIR
from services import autorestart
from services import mods as mods_svc
from services import server as server_svc
from utils.paths import resolve_instance

router = APIRouter()


@router.get("/watch")
async def watch_mods():
    """
    SSE stream that emits mods_changed when files are added/removed in the mods folder.
    Subscribe when on the mods page for instant updates.
    """
    server_dir = resolve_instance(SERVER_DIR)
    mods_dir = os.path.join(server_dir, "mods") if server_dir else ""

    async def generate():
        if not mods_dir or not os.path.isdir(mods_dir):
            yield f"event: error\ndata: {_json.dumps({'error': 'Mods folder not found'})}\n\n"
            return
        try:
            from watchfiles import awatch

            # Initial event so client knows we're ready
            yield f"event: ready\ndata: {_json.dumps({})}\n\n"
            async for _ in awatch(mods_dir):
                yield f"event: mods_changed\ndata: {_json.dumps({})}\n\n"
        except asyncio.CancelledError:
            pass
        except Exception as e:
            yield f"event: error\ndata: {_json.dumps({'error': str(e)})}\n\n"

    return StreamingResponse(generate(), media_type="text/event-stream")


@router.get("")
def list_mods():
    server_dir = resolve_instance(SERVER_DIR)
    return {"mods": mods_svc.list_mods(server_dir)}


@router.get("/nitrado-update-status")
def nitrado_update_status():
    """Check if Nitrado WebServer/Query plugins have updates available."""
    server_dir = resolve_instance(SERVER_DIR)
    if not server_dir or not os.path.isdir(server_dir):
        return {
            "update_available": False,
            "webserver": {"installed": None, "latest": None},
            "query": {"installed": None, "latest": None},
        }
    from services import nitrado_plugins as nitrado

    return nitrado.get_nitrado_update_status(server_dir)


@router.get("/nitrado-update-status-all")
def nitrado_update_status_all():
    """Per-instance Nitrado WebServer/Query update status (shared GitHub latest lookup)."""
    from services import instances as inst_svc
    from services import nitrado_plugins as nitrado
    from utils.paths import resolve_instance_by_name

    latest = nitrado.prefetch_nitrado_latest_versions()
    out: dict[str, dict] = {}
    for inst in inst_svc.list_instances():
        name = inst.get("name") or ""
        if not name:
            continue
        if not inst.get("installed"):
            out[name] = {
                "installed": False,
                "update_available": False,
                "webserver": {"installed": None, "latest": latest.get("webserver")},
                "query": {"installed": None, "latest": latest.get("query")},
            }
            continue
        server_dir = resolve_instance_by_name(name, SERVER_DIR)
        if not server_dir or not os.path.isdir(server_dir):
            out[name] = {
                "installed": True,
                "update_available": False,
                "webserver": {"installed": None, "latest": latest.get("webserver")},
                "query": {"installed": None, "latest": latest.get("query")},
            }
            continue
        status = nitrado.get_nitrado_update_status(server_dir, latest_versions=latest)
        status["installed"] = True
        out[name] = status
    return {"instances": out}


@router.post("/ensure-query-permissions")
def ensure_query_permissions():
    """
    Add nitrado.query.web.read.basic to ANONYMOUS so the manager can fetch player count.
    Safe to call repeatedly – merges with existing permissions.
    """
    server_dir = resolve_instance(SERVER_DIR)
    if not os.path.isdir(server_dir):
        return JSONResponse({"ok": False, "error": "Server not installed."}, status_code=400)
    from services.nitrado_plugins import _ensure_query_permissions

    _ensure_query_permissions(server_dir)
    return {"ok": True}


@router.post("/ensure-webserver-port")
def ensure_webserver_port():
    """
    Set Nitrado WebServer port to game_port+100 for this instance.
    Use when switching instances to avoid "Address already in use" conflicts.
    """
    server_dir = resolve_instance(SERVER_DIR)
    if not os.path.isdir(server_dir):
        return JSONResponse({"ok": False, "error": "Server not installed."}, status_code=400)
    from services.nitrado_plugins import _ensure_webserver_config
    from services.settings import get_active_instance, get_instance_port

    inst = get_active_instance()
    game_port, _ = get_instance_port(inst) if inst else (None, None)
    _ensure_webserver_config(server_dir, force_unique=True, game_port=game_port)
    return {"ok": True}


def _running_or_hold(inst: str | None) -> bool:
    """True when the instance's server runs (the caller refuses). Otherwise
    cancels and holds a pending crash restart, so the JVM can't start while
    mod files are being changed (a locked jar on Windows, a half-copied mod)."""
    if not inst:
        return False
    try:
        autorestart.hold_checked(inst, "mods", lambda: _raise_if_running(inst))
    except _Running:
        return True
    return False


class _Running(Exception):
    pass


def _raise_if_running(inst: str) -> None:
    if server_svc.is_instance_running(inst):
        raise _Running


@router.post("/upload")
def upload_mods(files: list[UploadFile] = File(...)):
    """Upload .jar file(s) to the mods folder. Requires server stopped.

    Plain def on purpose: FastAPI runs it in the threadpool, so copying large
    jars to disk doesn't block the event loop (SSE consoles, other requests).
    """
    from services.settings import get_active_instance

    inst = get_active_instance()
    if _running_or_hold(inst):
        return JSONResponse(
            {"ok": False, "error": "Stop the server before adding mods."},
            status_code=409,
        )
    server_dir = resolve_instance(SERVER_DIR)
    mods_dir = os.path.join(server_dir, "mods") if server_dir else ""
    if not mods_dir or not os.path.isdir(mods_dir):
        return JSONResponse(
            {"ok": False, "error": "Mods folder not found. Install the server first."},
            status_code=400,
        )
    uploaded: list[str] = []
    errors: list[str] = []
    for file in files:
        name = (file.filename or "").strip()
        if not name.lower().endswith(".jar"):
            errors.append(f"{name or 'file'}: not a .jar file")
            continue
        dest = os.path.join(mods_dir, os.path.basename(name))
        try:
            with open(dest, "wb") as f:
                shutil.copyfileobj(file.file, f)
            uploaded.append(name)
        except OSError as e:
            errors.append(f"{name}: {e}")
    if not uploaded:
        return JSONResponse(
            {"ok": False, "error": errors[0] if errors else "No valid .jar files."},
            status_code=400,
        )
    return {"ok": True, "uploaded": uploaded, "errors": errors if errors else None}


@router.post("/install-required")
def install_required_mods():
    """Download and install Nitrado WebServer + Query plugins. Requires active instance stopped."""
    from services.settings import get_active_instance

    inst = get_active_instance()
    if _running_or_hold(inst):
        return JSONResponse(
            {"ok": False, "error": "Stop this instance's server before installing required mods."},
            status_code=409,
        )
    server_dir = resolve_instance(SERVER_DIR)
    if not os.path.isdir(server_dir):
        return JSONResponse(
            {"ok": False, "error": "Server not installed. Install the server first."},
            status_code=400,
        )
    from services import nitrado_plugins as nitrado

    ok = nitrado.install_nitrado_plugins(server_dir)
    return {"ok": ok}


class ToggleRequest(BaseModel):
    path: str
    enabled: bool


@router.put("/toggle")
def toggle_mod(body: ToggleRequest):
    from services.settings import get_active_instance

    inst = get_active_instance()
    if _running_or_hold(inst):
        return JSONResponse(
            {
                "ok": False,
                "error": "Stop this instance's server before enabling or disabling mods.",
            },
            status_code=409,
        )
    server_dir = resolve_instance(SERVER_DIR)
    ok, err = mods_svc.toggle_mod(server_dir, body.path, body.enabled)
    if not ok:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    return {"ok": True}
