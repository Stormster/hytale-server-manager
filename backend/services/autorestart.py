"""
Crash auto-restart with backoff, plus the server event bus the UI turns into
desktop notifications.

What counts as a crash (decided in on_server_exit, from services/server.py):
  the process really ran and is really gone, its exit code is not 0 (a clean
  exit, e.g. `stop` typed in the console or an in-game stop), not 8 (Hytale's
  restart-for-update, handled by the server worker itself) and not 130
  (SIGINT), no stop was
  requested for it (Stop, stop_all, the updater's stop, or `stop` sent to its
  console; a requested stop that ends in a force-kill is still requested), no
  update is in progress, and the manager is not shutting down. Exit codes for
  failures a restart can't fix (2 auth, 5 missing plugin, 6 validation, 7
  missing assets, 10 verify; see EXIT_REASONS) are reported, not restarted.

Backoff: BACKOFF_SECONDS = 10, 30, 60, 120, 300 s, so at most MAX_ATTEMPTS = 5
restarts per crash series (about 8.7 minutes of trying). The first restart is
quick because most crashes are one-offs (out of memory, a bad mod tick); the
growing gaps stop a server that dies at boot from hammering the disk and log.
A crash after STABLE_UPTIME_SECONDS (10 min, longer than the whole backoff
sequence and than a boot) starts a new series, so a server that crashes now
and then is always brought back, while a crash loop gives up after 5 tries.

Every guard is checked again when the restart fires, not only when it is
scheduled. While an update runs, or another manager backend still runs the
server (stopping_elsewhere), the restart waits. A manual start or stop, a
restore, a delete or a rename cancels it, and so does "stop restarting".
On shutdown every pending restart is cancelled before the servers stop.

Per instance the feature can be turned off with
instance_server_settings[<name>]["auto_restart"] = false (default on).
"""

from __future__ import annotations

import asyncio
import sys
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Optional

BACKOFF_SECONDS: tuple[float, ...] = (10.0, 30.0, 60.0, 120.0, 300.0)
MAX_ATTEMPTS = len(BACKOFF_SECONDS)
STABLE_UPTIME_SECONDS = 600.0
# While an update runs or another backend still has the server, check again this often.
POSTPONE_SECONDS = 15.0
REQUESTED_RESTART_EXIT_CODE = 8

# Hytale's exit codes (ShutdownReason in HytaleServer.jar 0.5.9). /stop and an
# in-game stop exit 0; `/stop --crash` exits 1. Codes not listed (a JVM crash, a
# kill by the OS or Task Manager) are crashes too.
EXIT_REASONS = {
    0: "normal",
    1: "crash",
    2: "auth_failed",
    3: "world_gen_error",
    4: "client_gone",
    5: "missing_plugin",
    6: "validation_error",
    7: "missing_assets",
    8: "update",
    9: "mod_error",
    10: "verify_error",
    130: "sigint",
}
# Deliberate exits: never restarted. 130 = SIGINT (Ctrl-C), someone stopped it.
NOT_A_CRASH_EXIT_CODES = frozenset({0, REQUESTED_RESTART_EXIT_CODE, 130})
# Failures a restart can't fix (configuration or files): reported, not restarted.
NO_RESTART_EXIT_CODES = frozenset({2, 5, 6, 7, 10})

OutputCb = Optional[Callable[[str], None]]
DoneCb = Optional[Callable[[int], None]]


@dataclass
class _State:
    attempt: int = 0  # restarts used in the current crash series
    crashed: bool = False  # down after a crash: pending, postponed, cancelled or given up
    gave_up: bool = False
    cancelled: bool = False
    restart_at: Optional[float] = None  # epoch of the pending restart
    postponed_reason: Optional[str] = None
    generation: int = 0  # bumps on every schedule/cancel; a stale timer does nothing
    timer: Optional[threading.Timer] = None
    last_exit_code: Optional[int] = None
    last_crash_at: Optional[float] = None
    last_restart_at: Optional[float] = None
    log_tail: list[str] = field(default_factory=list)
    message: Optional[str] = None
    on_output: OutputCb = None
    on_done: DoneCb = None


_lock = threading.RLock()
_states: dict[str, _State] = {}
_shutting_down = False
# Starts the server for a restart; api/server.py installs one that reattaches
# the console. Returns True when the start was accepted.
Starter = Callable[[str, OutputCb, DoneCb], bool]
_starter: Optional[Starter] = None


def _default_starter(instance_name: str, on_output: OutputCb, on_done: DoneCb) -> bool:
    from services import server as server_svc

    return (
        server_svc.start(instance_name, on_output=on_output, on_done=on_done, auto_restart=True)
        is not None
    )


def set_starter(starter: Optional[Starter]) -> None:
    global _starter
    _starter = starter


def is_enabled(instance_name: str) -> bool:
    """The instance's auto_restart setting (default on)."""
    from services.settings import get_instance_server_settings_for

    try:
        value = get_instance_server_settings_for(instance_name).get("auto_restart", True)
    except Exception:
        return True
    return value if isinstance(value, bool) else True


def set_enabled(instance_name: str, enabled: bool) -> None:
    from services.settings import set_instance_server_settings

    set_instance_server_settings(instance_name, {"auto_restart": bool(enabled)})
    if not enabled:
        cancel(instance_name, reason="disabled")


# ---------------------------------------------------------------------------
# Exit classification and scheduling
# ---------------------------------------------------------------------------


def _update_in_progress() -> bool:
    from services import updater as updater_svc

    # "" (no active instance) and "__update_all__" are in progress too.
    return updater_svc.get_update_in_progress() is not None


def on_server_exit(
    *,
    instance_name: str,
    exit_code: int,
    launched: bool,
    process_gone: bool,
    uptime_seconds: float,
    stop_requested: bool,
    was_auto_restart: bool,
    log_tail: list[str],
    on_output: OutputCb = None,
    on_done: DoneCb = None,
) -> None:
    """Called by the server worker when it ends. Schedules a restart for a crash."""
    now = time.time()
    with _lock:
        if _shutting_down:
            return
        st = _states.setdefault(instance_name, _State())
        if not launched:
            if stop_requested:
                # Stopped while the restart was still starting: a requested
                # stop, not a failed restart.
                _clear_pending(st)
                st.attempt = 0
                st.crashed = st.gave_up = st.cancelled = False
                st.message = None
            elif was_auto_restart:
                # The restart itself could not launch (Java or files missing).
                _give_up(st, instance_name, "The restart failed: the server could not be launched.")
            return
        crashed = (
            process_gone
            and exit_code not in NOT_A_CRASH_EXIT_CODES
            and not stop_requested
            and not _update_in_progress()
        )
        if not crashed:
            # A clean or requested exit ends the crash series.
            _clear_pending(st)
            st.attempt = 0
            st.crashed = st.gave_up = st.cancelled = False
            st.message = None
            return

        if uptime_seconds >= STABLE_UPTIME_SECONDS:
            st.attempt = 0  # it ran stably: a new crash series
        _clear_pending(st)
        st.crashed = True
        st.gave_up = st.cancelled = False
        st.last_exit_code = exit_code
        st.last_crash_at = now
        st.log_tail = list(log_tail)
        st.on_output, st.on_done = on_output, on_done
        enabled = is_enabled(instance_name)
        reason = EXIT_REASONS.get(exit_code)
        if exit_code in NO_RESTART_EXIT_CODES:
            st.message = (
                f"The server stopped with exit code {exit_code} ({reason}). Restarting "
                "would not fix this; check the console."
            )
        elif not enabled:
            st.message = "The server crashed. Automatic restart is off for this server."
        elif st.attempt >= MAX_ATTEMPTS:
            st.gave_up = True
            st.message = (
                f"The server crashed {MAX_ATTEMPTS + 1} times in a row; "
                "automatic restarts stopped. Check the console for the cause."
            )
        else:
            delay = BACKOFF_SECONDS[st.attempt]
            st.attempt += 1
            st.message = (
                f"The server crashed (exit code {exit_code}); restarting in {int(delay)} s."
            )
            _schedule(st, instance_name, delay)
        publish("crashed", _crash_payload(instance_name, st))
    _log(instance_name, st.message or "")


def _schedule(st: _State, instance_name: str, delay: float) -> None:
    if st.timer is not None:
        st.timer.cancel()
    st.generation += 1
    st.restart_at = time.time() + delay
    timer = threading.Timer(delay, _fire, args=(instance_name, st.generation))
    timer.daemon = True
    timer.name = f"auto-restart-{instance_name}"
    st.timer = timer
    timer.start()


def _clear_pending(st: _State) -> bool:
    """Drop a pending or postponed restart. True when there was one."""
    had = st.timer is not None or st.restart_at is not None
    if st.timer is not None:
        st.timer.cancel()
    st.timer = None
    st.generation += 1
    st.restart_at = None
    st.postponed_reason = None
    return had


def _postpone_reason(instance_name: str) -> Optional[str]:
    from services import server as server_svc

    if _update_in_progress():
        return "updating"
    if server_svc.is_stopping_elsewhere(instance_name):
        return "stopping_elsewhere"
    return None


def _fire(instance_name: str, generation: int) -> None:
    from services import server as server_svc

    with _lock:
        st = _states.get(instance_name)
        if st is None or st.generation != generation or _shutting_down:
            return  # cancelled or superseded
        st.timer = None
        if server_svc.is_instance_running(instance_name):
            # Started by someone else meanwhile (that start normally cancels us).
            _clear_pending(st)
            st.crashed = False
            return
        if server_svc.get_stop_progress(instance_name) is not None:
            _clear_pending(st)
            return
        if not is_enabled(instance_name):
            _clear_pending(st)
            st.cancelled = True
            st.message = "Automatic restart was turned off."
            return
        reason = _postpone_reason(instance_name)
        if reason:
            _schedule(st, instance_name, POSTPONE_SECONDS)
            st.postponed_reason = reason  # after _schedule, which keeps it
            return
        st.restart_at = None
        st.postponed_reason = None
        st.last_restart_at = time.time()
        publish("restarting", _crash_payload(instance_name, st))
        starter = _starter or _default_starter
        # Under _lock: a restore/delete/rename calls cancel() first and so waits
        # here until start() has reserved the instance, then sees it running.
        try:
            ok = starter(instance_name, st.on_output, st.on_done)
        except Exception as exc:
            ok = False
            print(f"[auto-restart] Start of '{instance_name}' failed: {exc}", file=sys.stderr)
        if ok:
            st.crashed = False
            st.message = f"Restarted after a crash (attempt {st.attempt} of {MAX_ATTEMPTS})."
        elif server_svc.is_instance_running(instance_name):
            # Refused because a manual start got there first: that start owns it.
            _clear_pending(st)
            st.crashed = False
            st.message = None
        else:
            _give_up(st, instance_name, "The restart failed: the server could not be started.")
    _log(instance_name, st.message or "")


def _give_up(st: _State, instance_name: str, message: str) -> None:
    _clear_pending(st)
    st.crashed = True
    st.gave_up = True
    st.message = message
    publish("gave_up", _crash_payload(instance_name, st))


# ---------------------------------------------------------------------------
# Cancelling
# ---------------------------------------------------------------------------


def cancel(instance_name: Optional[str], reason: str = "user") -> bool:
    """Cancel a pending crash restart. True when one was pending."""
    if not instance_name:
        return False
    with _lock:
        st = _states.get(instance_name)
        if st is None or not _clear_pending(st):
            return False
        st.cancelled = True
        st.message = {
            "user": "Automatic restart cancelled.",
            "stopped": "Automatic restart cancelled: the server was stopped.",
            "disabled": "Automatic restart was turned off.",
        }.get(reason, f"Automatic restart cancelled ({reason}).")
        payload = _crash_payload(instance_name, st)
        payload["reason"] = reason
        publish("restart_cancelled", payload)
        return True


def on_manual_start(instance_name: str) -> None:
    """Any start that isn't an auto-restart takes over: cancel and reset."""
    with _lock:
        st = _states.get(instance_name)
        if st is None:
            return
        _clear_pending(st)
        st.attempt = 0
        st.crashed = st.gave_up = st.cancelled = False
        st.message = None


def forget(instance_name: str) -> None:
    """Drop all state of an instance (deleted or renamed)."""
    with _lock:
        st = _states.pop(instance_name, None)
        if st is not None:
            _clear_pending(st)


def shutdown() -> None:
    """Manager shutdown: cancel every pending restart, schedule no more."""
    global _shutting_down
    with _lock:
        _shutting_down = True
        for st in _states.values():
            _clear_pending(st)


# ---------------------------------------------------------------------------
# Status
# ---------------------------------------------------------------------------


def _iso(ts: Optional[float]) -> Optional[str]:
    return datetime.fromtimestamp(ts, tz=UTC).isoformat() if ts is not None else None


def _crash_payload(instance_name: str, st: _State) -> dict[str, Any]:
    now = time.time()
    return {
        "instance": instance_name,
        "crashed": st.crashed,
        "restart_pending": st.restart_at is not None,
        "restart_at": _iso(st.restart_at),
        "restart_in_seconds": max(0, int(st.restart_at - now)) if st.restart_at else None,
        "postponed_reason": st.postponed_reason,
        "attempt": st.attempt,
        "max_attempts": MAX_ATTEMPTS,
        "gave_up": st.gave_up,
        "cancelled": st.cancelled,
        "last_exit_code": st.last_exit_code,
        "exit_reason": EXIT_REASONS.get(st.last_exit_code)
        if st.last_exit_code is not None
        else None,
        "last_crash_at": _iso(st.last_crash_at),
        "last_restart_at": _iso(st.last_restart_at),
        "log_tail": list(st.log_tail),
        "message": st.message,
    }


def get_status() -> dict[str, dict[str, Any]]:
    """{instance: crash/restart state} for every instance with something to show."""
    from services import server as server_svc

    out: dict[str, dict[str, Any]] = {}
    with _lock:
        items = list(_states.items())
    for name, st in items:
        uptime = server_svc.get_uptime_seconds(name)
        with _lock:
            if uptime is not None and uptime >= STABLE_UPTIME_SECONDS and not st.crashed:
                st.attempt = 0  # running stably again: the series is over
            if not (st.crashed or st.attempt or st.restart_at):
                continue
            payload = _crash_payload(name, st)
        payload["enabled"] = is_enabled(name)
        out[name] = payload
    return out


def _log(instance_name: str, message: str) -> None:
    if message:
        print(f"[auto-restart] {instance_name}: {message}", file=sys.stderr, flush=True)


# ---------------------------------------------------------------------------
# Server event bus (GET /api/server/events). Thread-safe publish; each SSE
# subscriber gets events on its own event loop. The last EVENT_HISTORY events
# are kept so a client that reconnects (Last-Event-ID) misses nothing.
# ---------------------------------------------------------------------------

EVENT_HISTORY = 100
_events_lock = threading.Lock()
_events: deque[tuple[int, str, dict]] = deque(maxlen=EVENT_HISTORY)
_event_seq = 0
_subscribers: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue]] = []


def publish(event_type: str, payload: dict) -> int:
    global _event_seq
    data = dict(payload)
    data.setdefault("at", _iso(time.time()))
    with _events_lock:
        _event_seq += 1
        event = (_event_seq, event_type, data)
        _events.append(event)
        subscribers = list(_subscribers)
    for loop, queue in subscribers:
        try:
            loop.call_soon_threadsafe(queue.put_nowait, event)
        except RuntimeError:
            pass  # that client's loop is closed; it unsubscribes itself
    return event[0]


def subscribe(
    loop: asyncio.AbstractEventLoop, last_event_id: Optional[int] = None
) -> tuple[asyncio.Queue, list[tuple[int, str, dict]]]:
    """Register an SSE client. Returns its queue and the missed events to replay."""
    queue: asyncio.Queue = asyncio.Queue()
    with _events_lock:
        backlog = [e for e in _events if last_event_id is not None and e[0] > last_event_id]
        _subscribers.append((loop, queue))
    return queue, backlog


def unsubscribe(queue: asyncio.Queue) -> None:
    with _events_lock:
        _subscribers[:] = [(lp, q) for lp, q in _subscribers if q is not queue]
