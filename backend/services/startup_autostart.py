"""
"Start when the manager opens": start the flagged servers once, when the app launches.

Per instance: instance_server_settings[<name>]["start_on_launch"] = true
(default off; see services/settings.py).

First boot only. The Tauri shell sets HSM_AUTOSTART_SERVERS=1 on the first
backend it spawns per app process, and never on a respawn after a sidecar
crash (src-tauri/src/lib.rs). claim_first_boot() takes the flag out of this
process's environment, so a uvicorn restart inside the same process (main.py
run_server) or any child process can't see it again. Deciding in the shell,
not the frontend, means a webview reload can't trigger it and a manager
started hidden in the tray still starts its servers.

Every start goes through the same path as the Start button (api/server.py
_start_with_console): the preflight refuses while an update is in progress,
the instance is running, a backup/restore/delete/rename holds its files, or
another manager backend is still stopping it (stopping_elsewhere); then
services/server.start checks Java and assigns ports. On top of that a server
is skipped when it is not installed, when the manager is shutting down, or
when someone stopped, restored, deleted or renamed it (an auto-restart hold
taken after this run began; Stop all holds every instance). A refused server
is not retried: the reason goes to its console and to the log.

Starts are staggered so several JVMs don't boot at the same instant.
"""

from __future__ import annotations

import asyncio
import functools
import os
import sys
import threading
from collections.abc import Awaitable, Callable, MutableMapping
from typing import Optional

ENV_FLAG = "HSM_AUTOSTART_SERVERS"
# After the backend is up, before the first start (lets orphan cleanup and the
# UI's first requests settle).
INITIAL_DELAY_SECONDS = 3.0
# Between two starts.
STAGGER_SECONDS = 5.0

STARTED_LINE = (
    '[Manager] Starting automatically: "Start when the manager opens" is on for this server.'
)

_claim_lock = threading.Lock()

# A last check, run right before the start reserves the instance: None = go.
Guard = Callable[[], Optional[str]]
# (instance, line for its console, guard) -> None when started, else why not.
StartOne = Callable[[str, str, Guard], Awaitable[Optional[str]]]
# (instance, line) -> write a line to that server's console.
NoteFn = Callable[[str, str], None]
Sleep = Callable[[float], Awaitable[None]]


def claim_first_boot(environ: Optional[MutableMapping[str, str]] = None) -> bool:
    """True once per process, and only when the shell asked for it (first spawn)."""
    env = os.environ if environ is None else environ
    with _claim_lock:
        value = env.pop(ENV_FLAG, None)
    return value is not None and value.strip() == "1"


def flagged_instances() -> list[str]:
    """Instances with start_on_launch on, in the manager's display order.
    Ignored instances and stale settings of deleted ones are left out."""
    from services import instances as inst_svc
    from services.settings import get_instance_server_settings

    all_settings = get_instance_server_settings()
    names: list[str] = []
    for inst in inst_svc.list_instances():
        name = inst.get("name")
        entry = all_settings.get(name) if isinstance(name, str) else None
        if isinstance(entry, dict) and entry.get("start_on_launch") is True:
            names.append(name)  # type: ignore[arg-type]
    return names


def _skip_reason(name: str, run_stamp: int) -> Optional[str]:
    """Why this server must not be started now (beyond the start path's own checks)."""
    from services import autorestart
    from services import server as server_svc

    if autorestart.is_shutting_down():
        return "the manager is shutting down"
    if autorestart.is_held(name, run_stamp):
        return "it was stopped, restored, renamed or deleted after the manager opened"
    if not server_svc.is_installed_for(name):
        return "the server is not installed"
    return None


def _log(message: str) -> None:
    print(f"[startup-autostart] {message}", file=sys.stderr, flush=True)


async def run(
    start_one: StartOne,
    note: NoteFn,
    *,
    names: Optional[list[str]] = None,
    initial_delay: float = INITIAL_DELAY_SECONDS,
    stagger: float = STAGGER_SECONDS,
    sleep: Sleep = asyncio.sleep,
) -> dict[str, str]:
    """Start every flagged instance once, staggered. Returns {name: outcome}
    ("started", "skipped: ...", "failed: ...") for tests and the log."""
    from services import autorestart

    # Holds (Stop, Stop all, restore...) taken after this point skip a server.
    run_stamp = autorestart.stamp()
    await sleep(initial_delay)
    targets = flagged_instances() if names is None else list(names)
    results: dict[str, str] = {}
    if targets:
        _log(f"starting {len(targets)} server(s): {', '.join(targets)}")
    for i, name in enumerate(targets):
        if i:
            await sleep(stagger)
        reason = _skip_reason(name, run_stamp)
        if reason is not None:
            results[name] = f"skipped: {reason}"
            note(name, f"[Manager] Not started automatically: {reason}.")
            _log(f"{name}: not started ({reason})")
            continue
        # Checked again inside the start: a Stop all or shutdown can begin
        # while the start waits for the start lock and its preflight.
        guard = functools.partial(_skip_reason, name, run_stamp)
        try:
            error = await start_one(name, STARTED_LINE, guard)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            error = str(exc) or type(exc).__name__
        if error is None:
            results[name] = "started"
            _log(f"{name}: started")
        else:
            results[name] = f"failed: {error}"
            note(name, f"[Manager] Not started automatically: {error}")
            _log(f"{name}: not started ({error})")
    return results
