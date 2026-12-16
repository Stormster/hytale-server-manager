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
  update of this instance (or of all instances) is in progress, and the manager
  is not shutting down. Exit codes for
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
scheduled. While an update runs (pre-update backups run inside it), a manual
or scheduled backup is being copied (or another operation holds the instance
in services/server's operation registry), or another manager backend still
runs the server (stopping_elsewhere), the restart waits.

Holds: Stop, Stop All, "stop restarting", a restore, a delete, a rename and a
mod change cancel a pending restart AND hold the instance, so a crash whose
exit is only reported afterwards is not restarted either. (The JVM stops
counting as running before its worker reports the exit, so a Stop or a restore
can pass its "not running" check in between.) A hold is ordered against runs by
stamp(): it applies to every run reserved by start() before it, and the next
accepted start() lifts it. An operation that refuses because the server is
running releases its hold (release()), so a refused restore never turns off
crash restarts for that running server.
On shutdown every pending restart is cancelled before the servers stop.

Per instance the feature can be turned off with
instance_server_settings[<name>]["auto_restart"] = false (default on).
"""

from __future__ import annotations

import asyncio
import itertools
import os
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
    generation: int = 0  # set from _generation on every schedule/cancel; a stale timer does nothing
    run_stamp: Optional[int] = None  # stamp() of the start that ran the crashed server
    timer: Optional[threading.Timer] = None
    last_exit_code: Optional[int] = None
    last_crash_at: Optional[float] = None
    last_restart_at: Optional[float] = None
    log_tail: list[str] = field(default_factory=list)
    message: Optional[str] = None
    on_output: OutputCb = None
    on_done: DoneCb = None


@dataclass(eq=False)
class Hold:
    instance: str
    reason: str
    stamp: int
    at: float = field(default_factory=time.monotonic)


# A due restart that meets a hold younger than this waits (the operation's
# check may still refuse and release it); an older hold cancels it.
HOLD_SETTLE_SECONDS = 30.0


_lock = threading.RLock()
_states: dict[str, _State] = {}
_shutting_down = False
# Module-wide, so a timer blocked on _lock can never match a state that was
# forgotten and recreated meanwhile.
_generation = 0
# Ordering of starts and holds. next() on itertools.count is atomic under the GIL.
_stamps = itertools.count(1)
# Own dict, untouched by forget(): a deleted or renamed instance stays held
# for an exit reported after it was forgotten.
_holds: dict[str, list[Hold]] = {}
_global_hold_stamp = 0  # Stop All: holds every run reserved before it
# Instances whose files are being copied (manual backup): restarts wait.
_busy: dict[str, int] = {}
# Deleted or renamed away: a late exit report creates no state (no stale
# /status entry). A manual start under that name again clears it.
_forgotten: set[str] = set()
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


def stamp() -> int:
    """A number larger than every earlier stamp. start() takes one when it
    reserves an instance; every hold takes one."""
    return next(_stamps)


def _next_generation() -> int:
    global _generation
    _generation += 1
    return _generation


def _update_in_progress() -> bool:
    from services import updater as updater_svc

    # "" (no active instance) and "__update_all__" are in progress too.
    return updater_svc.get_update_in_progress() is not None


def _update_covers(instance_name: str) -> bool:
    """An update that may stop or touch this instance: its own, an update of
    all instances that picked this one, or one whose instance is unknown ("").
    Any other update does not make this one's crash a non-crash (it only
    postpones the restart, see _postpone_reason)."""
    from services import updater as updater_svc

    value = updater_svc.get_update_in_progress()
    if value is None:
        return False
    if value == "__update_all__":
        targets = updater_svc.get_update_targets()
        return targets is not None and instance_name in targets
    return value in (instance_name, "")


def _held(instance_name: str, run_stamp: Optional[int]) -> Optional[Hold]:
    """The hold that applies to a run reserved at run_stamp (None: unknown, so
    any hold applies), or None."""
    since = run_stamp if run_stamp is not None else 0
    if _global_hold_stamp > since:
        return Hold(instance_name, "stopped", _global_hold_stamp)
    for h in _holds.get(instance_name, ()):
        if h.stamp > since:
            return h
    return None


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
    run_stamp: Optional[int] = None,
) -> None:
    """Called by the server worker when it ends. Schedules a restart for a crash."""
    now = time.time()
    with _lock:
        if _shutting_down or instance_name in _forgotten:
            return
        st = _states.setdefault(instance_name, _State())
        held = _held(instance_name, run_stamp)
        if not launched:
            if stop_requested or held is not None:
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
            and not _update_covers(instance_name)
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
        st.run_stamp = run_stamp
        st.log_tail = list(log_tail)
        st.on_output, st.on_done = on_output, on_done
        enabled = is_enabled(instance_name)
        reason = EXIT_REASONS.get(exit_code)
        if held is not None:
            # Stopped, restored, deleted, renamed... after the process died but
            # before its exit was reported here: report it, never restart it.
            st.cancelled = True
            st.message = (
                f"The server crashed (exit code {exit_code}); not restarted because "
                f"{_HOLD_TEXT.get(held.reason, 'it was put on hold (' + held.reason + ')')}."
            )
        elif exit_code in NO_RESTART_EXIT_CODES:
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


_HOLD_TEXT = {
    "stopped": "it was stopped",
    "user": "automatic restart was cancelled",
    "restore": "a backup is being restored",
    "delete": "the instance was deleted",
    "rename": "the instance was renamed",
    "mods": "its mods were changed",
}


def _schedule(st: _State, instance_name: str, delay: float) -> None:
    if st.timer is not None:
        st.timer.cancel()
    st.generation = _next_generation()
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
    st.generation = _next_generation()
    st.restart_at = None
    st.postponed_reason = None
    return had


# services/server operation -> postponed_reason
_OPERATION_REASONS = {
    "backup": "backing_up",
    "restore": "restoring",
    "delete": "deleting",
    "rename": "renaming",
}


def _operation_reason(instance_name: str) -> Optional[str]:
    """Why start() would refuse now: a scheduled backup, restore, delete or
    rename holds the instance's files (services/server operation registry)."""
    from services import server as server_svc

    op = server_svc.get_instance_operation(instance_name)
    return None if op is None else _OPERATION_REASONS.get(op, op)


def _postpone_reason(instance_name: str) -> Optional[str]:
    from services import server as server_svc

    if _update_in_progress():
        return "updating"  # any update: it may share the server download and cache
    if _busy.get(instance_name):
        return "backing_up"
    op_reason = _operation_reason(instance_name)
    if op_reason:
        return op_reason
    if server_svc.is_stopping_elsewhere(instance_name):
        return "stopping_elsewhere"
    return None


def is_held(instance_name: str, run_stamp: Optional[int]) -> bool:
    """Whether a hold covers the run reserved at run_stamp (the exit-code-8
    relaunch asks this before it brings the server back)."""
    with _lock:
        return _held(instance_name, run_stamp) is not None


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
        held = _held(instance_name, st.run_stamp)
        if held is not None:
            if time.monotonic() - held.at < HOLD_SETTLE_SECONDS:
                # An operation took the hold and is still checking: wait. If it
                # goes ahead it cancels this restart (with an event); if it
                # refuses, it releases the hold and the restart goes on.
                _schedule(st, instance_name, POSTPONE_SECONDS)
                st.postponed_reason = "held"
                return
            _cancel_pending(instance_name, held.reason)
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
        # Under _lock: a restore/delete/rename/Stop holds first and so waits
        # here until start() has reserved the instance, then sees it running.
        # The cost: Stop, /status and shutdown wait for start()'s setup (port
        # assignment, config write, Java detection; a few seconds at most on a
        # cold Java lookup) whenever they meet a restart that is firing.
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
        elif (op_reason := _operation_reason(instance_name)) is not None:
            # A scheduled backup (or restore...) took the instance between the
            # check above and start(), which refused: wait for it, don't give up.
            _schedule(st, instance_name, POSTPONE_SECONDS)
            st.postponed_reason = op_reason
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


def _cancel_pending(instance_name: str, reason: str) -> bool:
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


def hold(instance_name: str, reason: str) -> Hold:
    """Cancel a pending restart and hold the instance: no run reserved before
    now is restarted, even if its crash is reported later. Lifted by the next
    accepted start(), or by release() when the caller then refuses because the
    server is running."""
    with _lock:
        h = Hold(instance_name, reason, stamp())
        _holds.setdefault(instance_name, []).append(h)
        _cancel_pending(instance_name, reason)
        return h


def hold_checked(
    instance_name: Optional[str], reason: str, check: Callable[[], None]
) -> Optional[Hold]:
    """hold(), then run the caller's "is it stopped?" check; if the check
    raises (the server is running), release the hold and re-raise. Hold first:
    a restart firing right now finishes reserving the instance before the hold
    is taken, so the check then sees it running."""
    if not instance_name:
        check()
        return None
    with _lock:
        # Stamp now; cancel the pending restart only once the check passes,
        # so a refused operation leaves it alone. Meanwhile _fire sees the
        # hold and won't start the server.
        h = Hold(instance_name, reason, stamp())
        _holds.setdefault(instance_name, []).append(h)
    try:
        check()
    except BaseException:
        release(h)
        raise
    with _lock:
        _cancel_pending(instance_name, reason)
    return h


def release(h: Hold) -> None:
    """Undo hold(): the operation did not go ahead (the server was running)."""
    with _lock:
        holds = _holds.get(h.instance, [])
        if h in holds:
            holds.remove(h)
        if not holds:
            _holds.pop(h.instance, None)


def cancel(instance_name: Optional[str], reason: str = "user") -> bool:
    """Cancel a pending crash restart. True when one was pending.

    "stopped" (Stop) also holds the instance (see hold()). "user" ("stop
    restarting") holds it only while it isn't running: once the restart has
    happened, the click must not turn off restarts for the running server.
    "disabled" needs no hold (the setting is checked again at every step)."""
    if not instance_name:
        return False
    from services import server as server_svc

    with _lock:
        # Inside _lock (order: _lock, then _server_lock, as in _fire): a
        # restart that is firing has reserved the instance by now, so a
        # "stop restarting" clicked as the countdown ends sees it running and
        # doesn't hold the restarted server.
        want_hold = reason == "stopped" or (
            reason == "user" and not server_svc.is_instance_running(instance_name)
        )
        if want_hold:
            # The newest Stop/"stop restarting" hold covers every older one.
            kept = [h for h in _holds.get(instance_name, []) if h.reason not in ("stopped", "user")]
            _holds[instance_name] = [*kept, Hold(instance_name, reason, stamp())]
        return _cancel_pending(instance_name, reason)


def hold_all(reason: str = "stopped") -> None:
    """Stop All: cancel every pending restart and hold every instance, also one
    whose crash is not reported yet (it is in no registry at that moment)."""
    global _global_hold_stamp
    with _lock:
        _global_hold_stamp = stamp()
        for name in list(_states):
            _cancel_pending(name, reason)


class postponing:
    """Context manager: while the instance's files are copied (a manual
    backup), a restart that comes due waits instead of starting mid-copy."""

    def __init__(self, instance_name: Optional[str]):
        self.instance = instance_name

    def __enter__(self) -> postponing:
        if self.instance:
            with _lock:
                _busy[self.instance] = _busy.get(self.instance, 0) + 1
        return self

    def __exit__(self, *exc: object) -> None:
        if self.instance:
            with _lock:
                left = _busy.get(self.instance, 0) - 1
                if left > 0:
                    _busy[self.instance] = left
                else:
                    _busy.pop(self.instance, None)


def on_manual_start(instance_name: str, run_stamp: Optional[int] = None) -> None:
    """Any accepted start that isn't an auto-restart takes over: cancel, reset,
    and lift the holds set before it."""
    with _lock:
        _forgotten.discard(instance_name)
        if run_stamp is not None:
            left = [h for h in _holds.get(instance_name, []) if h.stamp > run_stamp]
            if left:
                _holds[instance_name] = left
            else:
                _holds.pop(instance_name, None)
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
        _forgotten.add(instance_name)
        st = _states.pop(instance_name, None)
        if st is not None:
            _clear_pending(st)


def is_shutting_down() -> bool:
    """The manager is stopping: nothing may start a server any more."""
    return _shutting_down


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


def is_restart_pending(instance_name: str) -> bool:
    """A crash restart of the instance is scheduled or postponed (waiting for
    an update, a backup...). Under _lock: a restart that is firing has
    reserved the instance by the time this answers False."""
    with _lock:
        st = _states.get(instance_name)
        return st is not None and st.restart_at is not None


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
# Event ids are "<boot>-<seq>": a Last-Event-ID from an earlier backend process
# has another boot prefix, so the client gets this process's history instead of
# nothing (its seq would otherwise look newer than every event here).
_BOOT_ID = os.urandom(4).hex()
_events_lock = threading.Lock()
_events: deque[tuple[str, str, dict]] = deque(maxlen=EVENT_HISTORY)
_event_seq = 0
_subscribers: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue]] = []


def publish(event_type: str, payload: dict) -> str:
    global _event_seq
    data = dict(payload)
    data.setdefault("at", _iso(time.time()))
    with _events_lock:
        _event_seq += 1
        event = (f"{_BOOT_ID}-{_event_seq}", event_type, data)
        _events.append(event)
        subscribers = list(_subscribers)
    for loop, queue in subscribers:
        try:
            loop.call_soon_threadsafe(queue.put_nowait, event)
        except RuntimeError:
            pass  # that client's loop is closed; it unsubscribes itself
    return event[0]


def _seq_of(event_id: str) -> int:
    return int(event_id.rsplit("-", 1)[1])


def subscribe(
    loop: asyncio.AbstractEventLoop, last_event_id: Optional[str] = None
) -> tuple[asyncio.Queue, list[tuple[str, str, dict]]]:
    """Register an SSE client. Returns its queue and the missed events to
    replay: those after last_event_id, all kept ones for an id from an earlier
    backend process, none for a first connection (None)."""
    queue: asyncio.Queue = asyncio.Queue()
    last = (last_event_id or "").strip()
    with _events_lock:
        if not last:
            backlog = []
        else:
            boot, _, seq = last.rpartition("-")
            if boot == _BOOT_ID and seq.isdigit():
                backlog = [e for e in _events if _seq_of(e[0]) > int(seq)]
            else:
                backlog = list(_events)
        _subscribers.append((loop, queue))
    return queue, backlog


def unsubscribe(queue: asyncio.Queue) -> None:
    with _events_lock:
        _subscribers[:] = [(lp, q) for lp, q in _subscribers if q is not queue]
