"""
Server API routes – start / stop / status / live console SSE.
"""

import asyncio
import json
from collections import deque
from collections.abc import Callable
from datetime import UTC, datetime

from fastapi import APIRouter, Body, Request
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.concurrency import run_in_threadpool

from services import autorestart
from services import server as server_svc

router = APIRouter()


# ---------------------------------------------------------------------------
# Per-instance console state – bridges thread callbacks to async SSE subscribers
# ---------------------------------------------------------------------------


class _ConsoleManager:
    # Bounded: a server left running for days must not grow the backend
    # (and every new SSE subscriber's replay) without limit.
    MAX_LINES = 5000

    def __init__(self):
        self.buffer: deque[str] = deque(maxlen=self.MAX_LINES)
        self.subscribers: list[asyncio.Queue] = []
        self.server_active = False
        self.last_exit_code: int | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    def reset(self, loop: asyncio.AbstractEventLoop):
        # Keep subscribers: an SSE client attached before a restart must keep
        # receiving output, otherwise its console goes permanently blank.
        self.buffer.clear()
        self.server_active = True
        self.last_exit_code = None
        self._loop = loop

    def push_line(self, line: str):
        self.buffer.append(line)
        for q in list(self.subscribers):
            try:
                q.put_nowait(("output", line))
            except Exception:
                pass

    def push_done(self, code: int):
        self.server_active = False
        self.last_exit_code = code
        for q in list(self.subscribers):
            try:
                q.put_nowait(("done", code))
            except Exception:
                pass

    def prepare_restart(self, line: str):
        """A crash restart: the console is live again. Keeps the buffer, so the
        crash output stays visible above the new boot log."""
        self.server_active = True
        self.last_exit_code = None
        self.push_line(line)

    def on_output(self, line: str):
        if self._loop:
            self._loop.call_soon_threadsafe(self.push_line, line)

    def on_done(self, rc: int):
        if self._loop:
            self._loop.call_soon_threadsafe(self.push_done, rc)


_consoles: dict[str, _ConsoleManager] = {}


def _get_console(instance_name: str) -> _ConsoleManager:
    if instance_name not in _consoles:
        _consoles[instance_name] = _ConsoleManager()
    return _consoles[instance_name]


def _auto_restart_start(instance_name: str, on_output, on_done) -> bool:
    """services/autorestart's starter: restart after a crash with the console
    attached (also for a server first started by the addon without one)."""
    console = _consoles.get(instance_name)
    loop = console._loop if console is not None else None
    if console is not None and loop is not None and not loop.is_closed():
        try:
            loop.call_soon_threadsafe(
                console.prepare_restart, "[Manager] Restarting the server after a crash..."
            )
            on_output, on_done = console.on_output, console.on_done
        except RuntimeError:
            pass  # loop closed meanwhile: restart with the original callbacks
    thread = server_svc.start(
        instance_name, on_output=on_output, on_done=on_done, auto_restart=True
    )
    return thread is not None


autorestart.set_starter(_auto_restart_start)


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


def _usage(name: str) -> tuple:
    """(ram_mb, cpu_percent): the metrics sampler's latest values when fresh.
    Measuring again here would cut the sampler's CPU window short (psutil's
    figure is "since the previous call"), so only measure without a sample."""
    from services import metrics

    cached = metrics.get_cached_usage(name)
    return cached if cached is not None else server_svc.get_resource_usage(name)


def _players():
    """Players of the active instance: the sampler's fresh value when the active
    instance is running and the sampler got a count, else the live query
    (unchanged behaviour)."""
    from services import metrics
    from services.settings import get_active_instance

    active = get_active_instance()
    if active and server_svc.is_instance_running(active):
        fresh, players = metrics.get_cached_players(active)
        if fresh and players is not None:
            return players
    return server_svc.get_players()


@router.get("/status")
def status():
    # First: a restart firing during this call then shows as running below
    # instead of in neither field.
    auto_restart = autorestart.get_status()
    running_instance = server_svc.get_running_instance()
    running_instances = []
    # Usage per instance, from the metrics sampler's cache (see _usage).
    usage_cache: dict[str, tuple] = {}
    for name in server_svc.get_running_instances():
        uptime = server_svc.get_uptime_seconds(name)
        usage = _usage(name)
        usage_cache[name] = usage
        ram_mb, cpu_pct = usage
        game_port = server_svc.get_running_game_port(name)
        # A stopping server stays listed (its process is still up), so every
        # busy check (frontend and Rust) keeps treating it as running.
        stop_progress = server_svc.get_stop_progress(name)
        running_instances.append(
            {
                "name": name,
                "game_port": game_port,
                "uptime_seconds": round(uptime, 1) if uptime is not None else None,
                "ram_mb": ram_mb,
                "cpu_percent": cpu_pct,
                "stopping": stop_progress is not None,
                "stop_elapsed_seconds": round(stop_progress[0], 1) if stop_progress else None,
                # The graceful window of the stop in progress, else the one a stop
                # would use now; the frontend sizes its waits from it.
                "stop_timeout_seconds": (
                    stop_progress[1] if stop_progress else server_svc.get_stop_timeout(name)
                ),
            }
        )
    uptime = server_svc.get_uptime_seconds(running_instance) if running_instance else None
    if running_instance and running_instance in usage_cache:
        ram_mb, cpu_pct = usage_cache[running_instance]
    elif running_instance:
        ram_mb, cpu_pct = _usage(running_instance)
    else:
        ram_mb, cpu_pct = server_svc.get_resource_usage()
    players = _players()
    last_exit_time, last_exit_code = server_svc.get_last_exit_info()
    per_instance_exit = server_svc.get_per_instance_exit_info()

    from services import updater as updater_svc

    update_in_progress = updater_svc.get_update_in_progress()

    last_exits = {
        name: {
            "exit_time": datetime.fromtimestamp(ts, tz=UTC).isoformat(),
            "exit_code": code,
        }
        for name, (ts, code) in per_instance_exit.items()
    }

    return {
        "installed": server_svc.is_installed(),
        "running": server_svc.is_running(),
        "running_instance": running_instance,
        "running_instances": running_instances,
        "uptime_seconds": round(uptime, 1) if uptime is not None else None,
        "last_exit_time": (
            datetime.fromtimestamp(last_exit_time, tz=UTC).isoformat()
            if last_exit_time is not None
            else None
        ),
        "last_exit_code": last_exit_code,
        "last_exits": last_exits,
        "ram_mb": ram_mb,
        "cpu_percent": cpu_pct,
        "players": players,
        "update_in_progress": update_in_progress,
        # Instances an old manager backend is still stopping (can't start yet).
        "stopping_elsewhere": sorted(server_svc.get_servers_stopping_elsewhere()),
        # Crash and auto-restart state per instance (only instances with
        # something to show); see services/autorestart.py.
        "auto_restart": auto_restart,
    }


def _start_preflight(requested: str | None) -> tuple[str | None, JSONResponse | None]:
    """Blocking checks before a start (settings file, updater state)."""
    from services import updater as updater_svc
    from services.settings import get_active_instance

    inst = requested or get_active_instance()
    if not inst:
        return None, JSONResponse({"ok": False, "error": "No instance selected"}, status_code=400)
    if updater_svc.get_update_in_progress():
        return None, JSONResponse(
            {"ok": False, "error": "Cannot start server while an update is in progress."},
            status_code=409,
        )
    if server_svc.is_instance_running(inst):
        return None, JSONResponse(
            {"ok": False, "error": "That instance is already running"}, status_code=409
        )
    busy_op = server_svc.get_instance_operation(inst)
    if busy_op is not None:
        # A scheduled backup copy, restore, delete or rename is working on the files.
        return None, JSONResponse(
            {"ok": False, "error": server_svc.OPERATION_BUSY_MESSAGES.get(busy_op, busy_op)},
            status_code=409,
        )
    if server_svc.is_stopping_elsewhere(inst):
        # An old backend (the manager was relaunched) is still saving this
        # world; a second JVM would share its world files and port.
        return None, JSONResponse(
            {"ok": False, "error": server_svc.STOPPING_ELSEWHERE_MESSAGE}, status_code=409
        )
    return inst, None


# Start requests used to run start-to-finish on the event loop, so two of them
# could never interleave. The blocking parts now run in the threadpool; this
# lock keeps that ordering, so a double click still gets "already running"
# instead of resetting the first start's console.
_start_lock = asyncio.Lock()


class _Refused:
    def __init__(self, reason: str):
        self.reason = reason


def _start_unless(guard: Callable[[], str | None] | None, **kwargs):
    """services/server.start, unless `guard` (checked right before the start
    reserves the instance) names a reason not to."""
    if guard is not None:
        reason = guard()
        if reason is not None:
            return _Refused(reason)
    return server_svc.start(**kwargs)


async def _start_with_console(
    requested: str | None,
    note: str | None = None,
    guard: Callable[[], str | None] | None = None,
):
    """The Start button's path (also used by startup autostart): preflight,
    console reset, then services/server.start. `note` is written to the
    server's fresh console before it starts (why it was started). `guard`
    runs in the same thread right before services/server.start, so a Stop all
    or a shutdown that began while this waited for the lock is still seen."""
    loop = asyncio.get_running_loop()
    async with _start_lock:
        inst, error = await run_in_threadpool(_start_preflight, requested)
        if error is not None:
            return error

        console = _get_console(inst)
        console.reset(loop)
        if note:
            console.push_line(note)
        # Port assignment, config writes and the java command build all block.
        result = await run_in_threadpool(
            _start_unless,
            guard,
            instance_name=inst,
            on_output=console.on_output,
            on_done=console.on_done,
        )

    if isinstance(result, _Refused):
        return JSONResponse({"ok": False, "error": result.reason}, status_code=409)
    if result is None:
        return JSONResponse({"ok": False, "error": "Failed to start server"}, status_code=500)

    return {"ok": True}


@router.post("/start")
async def start(body: dict = Body(default=None)):
    return await _start_with_console((body or {}).get("instance"))


async def _autostart_one(name: str, note: str, guard: Callable[[], str | None]) -> str | None:
    """services/startup_autostart's starter: None when started, else the reason."""
    result = await _start_with_console(name, note=note, guard=guard)
    if isinstance(result, JSONResponse):
        try:
            return str(json.loads(bytes(result.body)).get("error") or "the start was refused")
        except (ValueError, AttributeError):
            return "the start was refused"
    return None


def _autostart_note(name: str, line: str) -> None:
    """A line in the server's console (on the event loop's thread)."""
    _get_console(name).push_line(line)


async def run_startup_autostart() -> dict[str, str]:
    """Start the servers marked "Start when the manager opens" (first boot only;
    main.py's lifespan decides). See services/startup_autostart.py."""
    from services import startup_autostart

    return await startup_autostart.run(_autostart_one, _autostart_note)


@router.post("/stop")
def stop(body: dict = Body(default=None)):
    """Stop one server (`instance`) or every server (`all`).

    By default waits until the process is gone (up to the graceful timeout
    plus the kill phase). `"wait": false` starts the stop and returns at once;
    the UI then follows `running_instances[].stopping` in /status.
    `"force": true` kills without waiting for a save (explicit user action only).
    In blocking mode a server that did not stop gives a 500 (also for `all`).
    """
    body = body or {}
    force = body.get("force") is True
    wait = body.get("wait") is not False
    if body.get("all"):
        if not wait:
            return {"ok": True, "stopping": server_svc.request_stop_all(force=force)}
        if not server_svc.stop_all(force=force):
            return JSONResponse(
                {
                    "ok": False,
                    "error": "A server process did not stop. Try again, or check the console.",
                },
                status_code=500,
            )
        return {"ok": True}
    instance_name = body.get("instance")
    if not wait:
        server_svc.request_stop(instance_name=instance_name, force=force)
        return {"ok": True}
    stopped = server_svc.stop(instance_name=instance_name, force=force)
    if not stopped:
        return JSONResponse(
            {
                "ok": False,
                "error": "The server process did not stop. Try again, or check the console.",
            },
            status_code=500,
        )
    return {"ok": True}


@router.post("/auto-restart/cancel")
def cancel_auto_restart(body: dict = Body(default=None)):
    """ "Stop restarting": cancel the pending crash restart of `instance`
    (default: the active instance). The crash state stays visible in /status."""
    from services.settings import get_active_instance

    inst = (body or {}).get("instance") or get_active_instance()
    if not inst or not isinstance(inst, str):
        return JSONResponse({"ok": False, "error": "No instance specified"}, status_code=400)
    return {"ok": True, "cancelled": autorestart.cancel(inst, reason="user")}


@router.put("/auto-restart")
def set_auto_restart(body: dict = Body(...)):
    """Turn crash auto-restart on or off for `instance` (`enabled`: bool, default on).
    Turning it off also cancels a pending restart."""
    inst = body.get("instance")
    enabled = body.get("enabled")
    if not inst or not isinstance(inst, str):
        return JSONResponse({"ok": False, "error": "instance is required"}, status_code=400)
    if not isinstance(enabled, bool):
        return JSONResponse(
            {"ok": False, "error": "enabled must be true or false"}, status_code=400
        )
    from services.settings import _validate_instance_name_for_settings

    try:
        _validate_instance_name_for_settings(inst)
    except ValueError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    autorestart.set_enabled(inst, enabled)
    return {"ok": True, "instance": inst, "enabled": autorestart.is_enabled(inst)}


@router.get("/events")
async def events(request: Request, last_event_id: str | None = None):
    """SSE stream of server lifecycle events for desktop notifications.

    Events: `crashed`, `restarting`, `gave_up`, `restart_cancelled`; data is
    the instance's auto-restart state (as in /status `auto_restart`) plus `at`.
    Each event has an `id:`; a reconnecting EventSource sends Last-Event-ID
    (or pass ?last_event_id=) and gets the events it missed replayed.
    """
    if last_event_id is None:
        last_event_id = request.headers.get("last-event-id")
    queue, backlog = autorestart.subscribe(asyncio.get_running_loop(), last_event_id)

    def _format(event) -> str:
        event_id, event_type, data = event
        return f"id: {event_id}\nevent: {event_type}\ndata: {json.dumps(data)}\n\n"

    async def generate():
        try:
            for event in backlog:
                yield _format(event)
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=30)
                    yield _format(event)
                except TimeoutError:
                    yield "event: ping\ndata: {}\n\n"
        finally:
            autorestart.unsubscribe(queue)

    return StreamingResponse(generate(), media_type="text/event-stream")


@router.post("/command")
def command(body: dict = Body(...)):
    """Send a command to the server's stdin (when running)."""
    from services.settings import get_active_instance

    cmd = body.get("command", "")
    instance_name = body.get("instance")
    if not isinstance(cmd, str):
        return JSONResponse({"ok": False, "error": "command must be a string"}, status_code=400)
    target = instance_name or get_active_instance()
    if not target or not server_svc.is_instance_running(target):
        return JSONResponse(
            {"ok": False, "error": f"Server '{target or '?'}' is not running"}, status_code=409
        )
    if server_svc.send_command(cmd, instance_name=instance_name):
        return {"ok": True}
    return JSONResponse({"ok": False, "error": "Failed to send command"}, status_code=500)


@router.get("/console")
async def console(instance: str | None = None):
    """SSE stream of live console output. ?instance=Name for specific instance."""
    from services.settings import get_active_instance

    inst = instance or get_active_instance()
    if not inst:
        return JSONResponse({"error": "No instance specified"}, status_code=400)
    console_mgr = _get_console(inst)
    queue: asyncio.Queue = asyncio.Queue()
    console_mgr.subscribers.append(queue)

    async def generate():
        try:
            for line in list(console_mgr.buffer):
                yield f"event: output\ndata: {json.dumps({'line': line})}\n\n"
            if not console_mgr.server_active and console_mgr.last_exit_code is not None:
                yield f"event: done\ndata: {json.dumps({'code': console_mgr.last_exit_code})}\n\n"
                return
            while True:
                try:
                    event_type, data = await asyncio.wait_for(queue.get(), timeout=30)
                    if event_type == "output":
                        yield f"event: output\ndata: {json.dumps({'line': data})}\n\n"
                    elif event_type == "done":
                        yield f"event: done\ndata: {json.dumps({'code': data})}\n\n"
                        break
                except TimeoutError:
                    yield "event: ping\ndata: {}\n\n"
        finally:
            if queue in console_mgr.subscribers:
                console_mgr.subscribers.remove(queue)

    return StreamingResponse(generate(), media_type="text/event-stream")
