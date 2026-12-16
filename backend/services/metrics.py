"""
Metrics history for charts: CPU %, RAM MB and player count of every running
server, sampled every SAMPLE_INTERVAL_SECONDS by one thread and kept for
HISTORY_SECONDS in memory (a ring buffer per instance, 360 samples).

* The sampler is the only regular caller of server.get_resource_usage: psutil's
  CPU figure is "usage since the previous call", so a second caller would cut
  the window short for both. /api/server/status reads get_cached_usage()
  instead and measures live only when no fresh sample exists.
* Players come from the Nitrado Query plugin per instance
  (nitrado_query.query_players_for), queried in parallel with a short budget so
  one slow server can't stall the samples of the others.
* When nothing runs, nothing is sampled (no psutil, no HTTP).
* A stopped server's history is dropped unless it is coming back: kept while
  it is starting (exit code 8 relaunch included) and while a crash restart is
  pending (services/autorestart, also while postponed). A clean exit (code 0)
  drops it at once; any other exit after EXIT_PENDING_SECONDS, enough for the
  crash to be reported and its restart scheduled.
  A server that restarted since the previous sample gets a gap: one sample of
  nulls (gap: true), which charts draw as a break in the line. The first
  sample of a new process has no CPU figure (psutil's first reading is 0).
"""

from __future__ import annotations

import sys
import threading
import time
from collections import deque
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, wait
from dataclasses import dataclass
from typing import Any, Optional

from services import server as server_svc

SAMPLE_INTERVAL_SECONDS = 5.0
HISTORY_SECONDS = 30 * 60.0
MAX_SAMPLES = int(HISTORY_SECONDS / SAMPLE_INTERVAL_SECONDS)  # 360
# A cached sample younger than this is fresh enough for /status.
CACHE_MAX_AGE_SECONDS = SAMPLE_INTERVAL_SECONDS * 2
# All player queries of one tick share this budget (requests' own timeout is 2 s).
PLAYERS_BUDGET_SECONDS = 2.5
MAX_POINTS = MAX_SAMPLES
SPARKLINE_POINTS = 60
# The worker records a run's exit only after draining its output, and reports
# a crash to services/autorestart just after that; until a restart is pending
# (or the exit-code-8 relaunch counts as starting) keep history this long.
EXIT_PENDING_SECONDS = 3 * SAMPLE_INTERVAL_SECONDS


@dataclass(frozen=True)
class Sample:
    t: float  # epoch seconds
    cpu_percent: Optional[float]
    ram_mb: Optional[float]
    players: Optional[int]
    gap: bool = False  # a break: the server restarted since the previous sample


class RingBuffer:
    """The last MAX_SAMPLES samples of one instance, oldest first."""

    def __init__(self, maxlen: int = MAX_SAMPLES):
        self._samples: deque[Sample] = deque(maxlen=maxlen)

    def append(self, sample: Sample) -> None:
        self._samples.append(sample)

    def mark_gap(self, t: float) -> None:
        """Add a break before the next sample at *t*. Stamped between the last
        sample and *t* so the two never share a time."""
        if self._samples and not self._samples[-1].gap:
            last = self._samples[-1].t
            at = max(last + 0.001, t - SAMPLE_INTERVAL_SECONDS / 2)
            self._samples.append(Sample(min(at, t - 0.001), None, None, None, gap=True))

    def last_time(self) -> Optional[float]:
        return self._samples[-1].t if self._samples else None

    def since(self, start: float) -> list[Sample]:
        return [s for s in self._samples if s.t >= start]

    def __len__(self) -> int:
        return len(self._samples)


_lock = threading.Lock()
_buffers: dict[str, RingBuffer] = {}
_identity: dict[str, tuple[int, float]] = {}  # instance -> (pid, start_time) last sampled
# instance -> (time.monotonic(), ram_mb, cpu_percent, players, identity) of the last sample
_latest: dict[
    str, tuple[float, Optional[float], Optional[float], Optional[int], tuple[int, float]]
] = {}


def _query_players(instance_name: str) -> Optional[int]:
    from services import nitrado_query

    try:
        return nitrado_query.query_players_for(instance_name)
    except Exception:
        return None


_players_source: Callable[[str], Optional[int]] = _query_players
_executor: Optional[ThreadPoolExecutor] = None


def _players_for(names: list[str]) -> dict[str, Optional[int]]:
    global _executor
    if not names or _stop.is_set():
        # Stopping: don't recreate the executor stop_sampler() just shut down.
        return {}
    if _executor is None:
        _executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="metrics-players")
    futures = {name: _executor.submit(_players_source, name) for name in names}
    wait(list(futures.values()), timeout=PLAYERS_BUDGET_SECONDS)
    out: dict[str, Optional[int]] = {}
    for name, future in futures.items():
        out[name] = future.result() if future.done() and not future.exception() else None
    return out


def _restart_pending(name: str) -> bool:
    try:
        from services import autorestart

        return autorestart.is_restart_pending(name)
    except Exception:
        return False


def _keep_history(name: str, now: float, last_sample: Optional[float]) -> bool:
    """A server that isn't running now but may be back soon: still starting
    (start, staged update, exit code 8 relaunch), waiting for its crash
    restart, or just gone with its exit not recorded or not yet reported
    (EXIT_PENDING_SECONDS). A clean stop (code 0) is dropped at once; a stop,
    give-up or cancel without a pending restart after that short grace."""
    # Pending restart first: once it answers False, a restart that was firing
    # has reserved the instance, so the running check below sees it. The other
    # order can miss the restart in between and drop the history it keeps.
    if _restart_pending(name):
        return True
    if server_svc.is_instance_running(name):  # includes "starting"
        return True
    exit_info = server_svc.get_per_instance_exit_info().get(name)
    if exit_info is None or (last_sample is not None and exit_info[0] < last_sample):
        # No exit recorded for the run sampled last: briefly, it may relaunch.
        return last_sample is not None and now - last_sample < EXIT_PENDING_SECONDS
    exit_time, exit_code = exit_info
    # Non-zero: the crash report (and a restart) follows within moments.
    return exit_code != 0 and now - exit_time < EXIT_PENDING_SECONDS


def tick(now: Optional[float] = None) -> list[str]:
    """Take one sample of every running server. Returns the instances sampled."""
    now = time.time() if now is None else now
    running = server_svc.get_running_instances()
    with _lock:
        not_running = [n for n in _buffers if n not in running]
        for name in not_running:
            _latest.pop(name, None)  # never serve a gone process's values to /status
    for name in not_running:
        with _lock:
            buf = _buffers.get(name)
            last = buf.last_time() if buf is not None else None
        if not _keep_history(name, now, last):
            with _lock:
                _buffers.pop(name, None)
                _identity.pop(name, None)
    if not running:
        return []

    usage: dict[str, tuple[Optional[float], Optional[float]]] = {}
    identities: dict[str, Optional[tuple[int, float]]] = {}
    for name in running:
        identities[name] = server_svc.get_process_identity(name)
        usage[name] = server_svc.get_resource_usage(name)
    players = _players_for(running)

    mono = time.monotonic()
    sampled = []
    with _lock:
        for name in running:
            identity = identities[name]
            if identity is None:
                continue  # exited between the listing and the sample
            buf = _buffers.get(name)
            new_process = _identity.get(name) != identity
            if buf is None:
                buf = _buffers[name] = RingBuffer()
            elif new_process:
                buf.mark_gap(now)  # a new process since the last sample
            _identity[name] = identity
            ram_mb, cpu = usage[name]
            # psutil's first CPU reading of a process is 0.0, not a measurement.
            history_cpu = None if new_process else cpu
            buf.append(Sample(now, history_cpu, ram_mb, players.get(name)))
            _latest[name] = (mono, ram_mb, cpu, players.get(name), identity)
            sampled.append(name)
    return sampled


def _fresh_latest(instance_name: str):
    """The latest sample if it is recent and of the process running now."""
    with _lock:
        latest = _latest.get(instance_name)
    if latest is None or time.monotonic() - latest[0] > CACHE_MAX_AGE_SECONDS:
        return None
    if server_svc.get_process_identity(instance_name) != latest[4]:
        return None  # restarted since: those were the old process's figures
    return latest


def get_cached_usage(instance_name: str) -> Optional[tuple[Optional[float], Optional[float]]]:
    """(ram_mb, cpu_percent) of the latest sample if it is fresh, else None."""
    latest = _fresh_latest(instance_name)
    return None if latest is None else (latest[1], latest[2])


def get_cached_players(instance_name: str) -> tuple[bool, Optional[int]]:
    """(fresh, players) of the latest sample."""
    latest = _fresh_latest(instance_name)
    return (False, None) if latest is None else (True, latest[3])


# ---------------------------------------------------------------------------
# Series for the API
# ---------------------------------------------------------------------------


def _round(value: Optional[float], digits: int) -> Optional[float]:
    return None if value is None else round(float(value), digits)


def downsample(
    samples: list[Sample], start: float, end: float, points: int
) -> list[dict[str, Any]]:
    """Average *samples* into *points* equal time buckets over [start, end).

    Bucket i covers [start + i*w, start + (i+1)*w) and is stamped with its end.
    CPU and RAM are the mean of the bucket's samples, players the maximum. A
    bucket with no data (before the server started, or only a restart gap) is
    all nulls, so every instance gets the same x positions. `gap` is true for a
    bucket that holds a restart, so a chart can mark it.
    """
    points = max(1, int(points))
    width = (end - start) / points
    buckets: list[list[Sample]] = [[] for _ in range(points)]
    for s in samples:
        if not (start <= s.t < end):
            continue
        index = min(points - 1, int((s.t - start) / width))
        buckets[index].append(s)
    out = []
    for i, bucket in enumerate(buckets):
        data = [s for s in bucket if not s.gap]
        cpus = [s.cpu_percent for s in data if s.cpu_percent is not None]
        rams = [s.ram_mb for s in data if s.ram_mb is not None]
        plays = [s.players for s in data if s.players is not None]
        out.append(
            {
                "t": round(start + (i + 1) * width, 3),
                "cpu_percent": _round(sum(cpus) / len(cpus), 1) if cpus else None,
                "ram_mb": _round(sum(rams) / len(rams), 0) if rams else None,
                "players": max(plays) if plays else None,
                "gap": any(s.gap for s in bucket),
            }
        )
    return out


def effective_points(points: int, window_seconds: float) -> int:
    """No more buckets than samples in the window: finer buckets would be
    mostly empty (all-null rows between real ones)."""
    most = max(1, int(window_seconds / SAMPLE_INTERVAL_SECONDS))
    return max(1, min(int(points), most))


def _columns(rows: list[dict[str, Any]]) -> dict[str, list]:
    return {
        "t": [r["t"] for r in rows],
        "cpu_percent": [r["cpu_percent"] for r in rows],
        "ram_mb": [r["ram_mb"] for r in rows],
        "players": [r["players"] for r in rows],
        "gap": [r["gap"] for r in rows],
    }


def get_series(
    instance_name: str,
    points: Optional[int] = None,
    window_seconds: float = HISTORY_SECONDS,
    now: Optional[float] = None,
) -> dict[str, Any]:
    """An instance's history as columns (t in epoch seconds, nulls for gaps).

    Without *points* every raw sample of the window is returned (gap samples
    included, as nulls); with *points* it is downsampled to that many buckets.
    """
    now = time.time() if now is None else now
    window_seconds = max(SAMPLE_INTERVAL_SECONDS, min(HISTORY_SECONDS, float(window_seconds)))
    start = now - window_seconds
    with _lock:
        buf = _buffers.get(instance_name)
        samples = buf.since(start) if buf is not None else []
    if points is None:
        rows = [
            {
                "t": round(s.t, 3),
                "cpu_percent": _round(s.cpu_percent, 1),
                "ram_mb": _round(s.ram_mb, 0),
                "players": s.players,
                "gap": s.gap,
            }
            for s in samples
        ]
    else:
        rows = downsample(samples, start, now, effective_points(points, window_seconds))
    return {
        "instance": instance_name,
        "running": server_svc.is_instance_running(instance_name),
        "interval_seconds": SAMPLE_INTERVAL_SECONDS,
        "window_seconds": window_seconds,
        "points": len(rows),
        **_columns(rows),
    }


def get_sparklines(
    points: int = SPARKLINE_POINTS,
    window_seconds: float = HISTORY_SECONDS,
    now: Optional[float] = None,
) -> dict[str, Any]:
    """Every instance with history, downsampled to the same *points* buckets."""
    now = time.time() if now is None else now
    window_seconds = max(SAMPLE_INTERVAL_SECONDS, min(HISTORY_SECONDS, float(window_seconds)))
    points = effective_points(points, window_seconds)
    with _lock:
        names = sorted(_buffers)
    instances = {}
    for name in names:
        series = get_series(name, points=points, window_seconds=window_seconds, now=now)
        latest = _fresh_latest(name)
        series["latest"] = (
            {
                "ram_mb": _round(latest[1], 0),
                "cpu_percent": _round(latest[2], 1),
                "players": latest[3],
            }
            if latest is not None
            else None
        )
        instances[name] = series
    return {
        "interval_seconds": SAMPLE_INTERVAL_SECONDS,
        "window_seconds": window_seconds,
        "points": points,
        "instances": instances,
    }


# ---------------------------------------------------------------------------
# Sampler thread
# ---------------------------------------------------------------------------

_thread: Optional[threading.Thread] = None
_stop = threading.Event()


def _loop() -> None:
    next_at = time.monotonic()
    while not _stop.is_set():
        try:
            tick()
        except Exception as exc:
            print(f"[metrics] Sampling failed: {exc}", file=sys.stderr, flush=True)
        next_at += SAMPLE_INTERVAL_SECONDS
        delay = next_at - time.monotonic()
        if delay < 0:  # fell behind (or the machine slept): don't catch up
            next_at = time.monotonic()
            delay = 0
        _stop.wait(delay or SAMPLE_INTERVAL_SECONDS)


def start_sampler() -> None:
    global _thread
    if _thread is not None and _thread.is_alive():
        return
    _stop.clear()
    _thread = threading.Thread(target=_loop, name="metrics-sampler", daemon=True)
    _thread.start()


def stop_sampler(timeout: float = 5.0) -> None:
    global _thread, _executor
    _stop.set()
    if _thread is not None:
        _thread.join(timeout)
    _thread = None
    if _executor is not None:
        _executor.shutdown(wait=False, cancel_futures=True)
        _executor = None
