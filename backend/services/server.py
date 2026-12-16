"""
Server lifecycle – start / stop / status.

Supports multiple concurrent servers; each uses a unique game port (--bind).
Nitrado WebServer runs on game_port + 100.
"""

import os

try:
    import psutil
except ImportError:
    psutil = None
import shutil
import subprocess
import sys
import threading
import time
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Optional

from config import SERVER_DIR, SERVER_JAR
from services.settings import (
    STOP_TIMEOUT_MAX_SECONDS,
    STOP_TIMEOUT_MIN_SECONDS,
    clamp_stop_timeout,
    get_active_instance,
    get_instance_server_settings_for,
)
from utils.paths import resolve_instance, resolve_instance_by_name
from utils.process import child_env


@dataclass
class _ProcessEntry:
    process: subprocess.Popen
    thread: threading.Thread
    start_time: float
    game_port: int
    console_callback: Callable[[str], None]
    done_callback: Callable[[int], None]
    psutil_process: object = None  # persistent psutil.Process for CPU tracking
    psutil_children: dict = field(default_factory=dict)  # pid -> psutil.Process for CPU tracking
    # The command line the process was started with (scheduled backups read the
    # Hytale backup directory from it: it is what the running server uses).
    cmd: list[str] = field(default_factory=list)


_server_processes: dict[str, _ProcessEntry] = {}
_server_lock = threading.Lock()
# Instances whose start was accepted but whose process isn't registered yet.
# Closes the double-start window between the API check and Popen returning.
_starting: set[str] = set()
# Instances the user asked to stop – suppresses the automatic rc==8 restart.
_stop_requested: set[str] = set()
_last_exit_time: Optional[float] = None
_last_exit_code: Optional[int] = None
_per_instance_exit: dict[str, tuple[float, int]] = {}  # instance -> (time, code)
# The last console lines of each instance's current (or last) process, for the
# crash report. Filled by _pump_console; cleared when a new process starts.
RECENT_OUTPUT_LINES = 20
_RECENT_LINE_MAX_CHARS = 500
_recent_output: dict[str, deque] = {}

# ---------------------------------------------------------------------------
# Per-instance file operations. A scheduled backup, a restore, a delete or a
# rename works on an instance's folder for a while; only one may run at a time,
# and the server must not start meanwhile (a start during a backup copy would
# tear the copy; a start during a restore would run a half-swapped world).
# ---------------------------------------------------------------------------
_ops_lock = threading.Lock()
_ops_changed = threading.Condition(_ops_lock)
_instance_ops: dict[str, str] = {}

OPERATION_BUSY_MESSAGES = {
    "backup": "A scheduled backup of this server is running. Try again when it finishes.",
    "restore": "A backup is being restored for this server. Try again when it finishes.",
    "delete": "This server is being deleted.",
    "rename": "This server is being renamed. Try again in a moment.",
}


class InstanceBusyError(ValueError):
    """Another file operation is running on this instance."""

    def __init__(self, instance_name: str, operation: str):
        self.instance_name = instance_name
        self.operation = operation
        super().__init__(
            OPERATION_BUSY_MESSAGES.get(
                operation, "Another operation is running on this server. Try again in a moment."
            )
        )


@contextmanager
def instance_operation(instance_name: str, operation: str) -> Iterator[None]:
    """Hold *operation* on *instance_name* for the duration of the block.

    Raises InstanceBusyError at once (never waits) when another operation holds
    the instance. start() refuses while any operation is held.
    """
    with _ops_lock:
        current = _instance_ops.get(instance_name)
        if current is not None:
            raise InstanceBusyError(instance_name, current)
        _instance_ops[instance_name] = operation
    try:
        yield
    finally:
        with _ops_changed:
            if _instance_ops.get(instance_name) == operation:
                del _instance_ops[instance_name]
            _ops_changed.notify_all()


def get_instance_operation(instance_name: Optional[str]) -> Optional[str]:
    """The file operation running on this instance ("backup", "restore", ...), else None."""
    if not instance_name:
        return None
    with _ops_lock:
        return _instance_ops.get(instance_name)


def wait_for_instance_operation(
    instance_name: Optional[str],
    timeout: float,
    cancelled: Optional[Callable[[], bool]] = None,
) -> bool:
    """Block until no file operation holds the instance. True when it is free;
    False on timeout or, within about a second, once ``cancelled()`` is true.
    ``cancelled`` runs under _ops_lock, so it must not take _server_lock."""
    if not instance_name:
        return True
    deadline = time.monotonic() + max(0.0, timeout)
    with _ops_changed:
        while instance_name in _instance_ops:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or (cancelled is not None and cancelled()):
                return False
            _ops_changed.wait(timeout=min(remaining, 1.0))
    return True


# ---------------------------------------------------------------------------
# Graceful stop. A Hytale server saves the world while it shuts down, so a
# force-kill before it exits can cut a save off. stop() waits this long after
# sending `stop` before it kills the process tree. Per instance it can be set
# as instance_server_settings[<name>]["stop_timeout_seconds"].
# ---------------------------------------------------------------------------
DEFAULT_STOP_TIMEOUT_SECONDS = 90.0
# Allowed range of the per-instance setting (clamped in services/settings.py).
MIN_STOP_TIMEOUT_SECONDS = STOP_TIMEOUT_MIN_SECONDS
MAX_STOP_TIMEOUT_SECONDS = STOP_TIMEOUT_MAX_SECONDS
# Upper bound of the kill phase after the graceful window (taskkill 5 s +
# wait 2 s on Windows; SIGTERM wait 4 s + SIGKILL + wait 2 s on POSIX).
# The frontend adds the same allowance (src/lib/serverActivity.ts).
KILL_GRACE_SECONDS = 15.0
# How long stop() waits for a server that is still starting (a staged update
# being copied in, or a restart after exit code 8) to either be cancelled or
# come up, so it can be stopped too.
STARTING_WAIT_SECONDS = 120.0
# How long a relaunch after exit code 8 waits for a backup or restore that
# holds the instance (see instance_operation).
OPERATION_WAIT_SECONDS = 30 * 60.0


@dataclass
class _StopJob:
    """One stop in progress for an instance. Later stop() calls join it."""

    started: float
    timeout: float
    done: threading.Event = field(default_factory=threading.Event)


_stop_jobs: dict[str, _StopJob] = {}


# ---------------------------------------------------------------------------
# Running-server registry: written on every start/stop so that after a manager
# crash we can find (and stop) game servers that would otherwise be orphaned,
# holding their ports and world files with no way to stop them from the UI.
# ---------------------------------------------------------------------------


def _registry_path() -> str:
    from utils import appdirs

    return os.path.join(appdirs.registry_dir(), "running_servers.json")


def _read_registry() -> Optional[dict]:
    import json as _json

    try:
        with open(_registry_path(), encoding="utf-8") as f:
            data = _json.load(f)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _registry_managers(data: dict) -> list[tuple[int, dict]]:
    """(manager_pid, {instance: {pid, port}}) for every manager in a registry.

    The file holds the last writer's servers, plus `other_managers`: entries
    of other manager backends that were still alive at that write (on Linux an
    old backend can still be stopping servers after the app was relaunched).
    """
    managers: list[tuple[int, dict]] = []
    top = data.get("manager_pid")
    if isinstance(top, int):
        managers.append((top, data.get("servers") or {}))
    others = data.get("other_managers")
    if isinstance(others, dict):
        for key, value in others.items():
            if str(key).isdigit() and isinstance(value, dict):
                managers.append((int(key), value.get("servers") or {}))
    return [(pid, servers) for pid, servers in managers if isinstance(servers, dict)]


def _pid_alive(pid: int) -> bool:
    if psutil is None:
        return False
    try:
        return psutil.pid_exists(pid)
    except Exception:
        return False


def _is_hytale_server_pid(pid) -> bool:
    """True if *pid* is alive and still looks like a Hytale server (PID reuse guard)."""
    if not isinstance(pid, int) or psutil is None:
        return False
    try:
        return "HytaleServer.jar" in " ".join(psutil.Process(pid).cmdline())
    except Exception:
        return False


def _write_running_registry() -> None:
    """Persist {instance: {pid, port}} plus our own pid. Best-effort.

    Keeps the entries of other manager backends that are still alive, so a
    relaunched manager never erases the servers an old backend is still
    stopping (and can't then start a second JVM on the same world).
    """
    try:
        from utils.atomic_io import atomic_write_json

        with _server_lock:
            entries = {
                name: {"pid": e.process.pid, "port": e.game_port}
                for name, e in _server_processes.items()
                if e.process.poll() is None
            }
        me = os.getpid()
        others = {
            str(pid): {"servers": servers}
            for pid, servers in _registry_managers(_read_registry() or {})
            if pid != me and servers and _pid_alive(pid)
        }
        data: dict = {"manager_pid": me, "servers": entries}
        if others:
            data["other_managers"] = others
        atomic_write_json(_registry_path(), data)
    except Exception:
        pass


def get_servers_stopping_elsewhere() -> dict[str, int]:
    """{instance: pid} of Hytale servers another live manager backend still
    runs, e.g. an old backend finishing a graceful stop after the app was
    relaunched. This backend must not start those instances meanwhile."""
    if psutil is None:
        return {}
    data = _read_registry()
    if not data:
        return {}
    me = os.getpid()
    found: dict[str, int] = {}
    for manager_pid, servers in _registry_managers(data):
        if manager_pid == me or not _pid_alive(manager_pid):
            continue
        for name, info in servers.items():
            pid = info.get("pid") if isinstance(info, dict) else None
            if _is_hytale_server_pid(pid):
                found[name] = pid
    return found


STOPPING_ELSEWHERE_MESSAGE = (
    "This server is still stopping from a previous session; try again in a moment."
)


def is_stopping_elsewhere(instance_name: Optional[str]) -> bool:
    """True while another live manager backend still runs this instance's
    server. Nothing may start it or write into its folder until it is gone."""
    return bool(instance_name) and instance_name in get_servers_stopping_elsewhere()


def reconcile_orphaned_servers() -> None:
    """On backend startup: stop game servers left behind by a crashed manager.

    Only acts on servers whose manager process is gone (a live one owns its
    servers and may still be stopping them), and only on PIDs whose command
    line still looks like a Hytale server (PID reuse guard).
    """
    path = _registry_path()
    if not os.path.isfile(path):
        return
    data = _read_registry()
    if data is None:
        try:
            os.remove(path)
        except OSError:
            pass
        return

    me = os.getpid()
    keep: dict[str, dict] = {}
    for manager_pid, servers in _registry_managers(data):
        if manager_pid == me:
            continue
        if _pid_alive(manager_pid):
            # Another manager instance is alive and owns these servers.
            keep[str(manager_pid)] = {"servers": servers}
            continue
        for name, info in servers.items():
            pid = info.get("pid") if isinstance(info, dict) else None
            if not isinstance(pid, int) or psutil is None:
                continue
            try:
                proc = psutil.Process(pid)
                cmdline = " ".join(proc.cmdline())
                if "HytaleServer.jar" not in cmdline:
                    continue  # PID was reused by an unrelated process
                print(
                    f"[server] Stopping orphaned server '{name}' (pid {pid}) from a previous session...",
                    file=sys.stderr,
                    flush=True,
                )
                children = proc.children(recursive=True)
                proc.terminate()
                try:
                    proc.wait(timeout=10)
                except psutil.TimeoutExpired:
                    proc.kill()
                for child in children:
                    try:
                        child.terminate()
                    except psutil.NoSuchProcess:
                        pass
            except psutil.NoSuchProcess:
                continue
            except Exception as exc:
                print(
                    f"[server] Could not stop orphan '{name}': {exc}", file=sys.stderr, flush=True
                )

    try:
        if keep:
            from utils.atomic_io import atomic_write_json

            atomic_write_json(path, {"manager_pid": me, "servers": {}, "other_managers": keep})
        else:
            os.remove(path)
    except OSError:
        pass


def is_installed() -> bool:
    return os.path.isfile(resolve_instance(SERVER_JAR))


def is_installed_for(instance_name: str) -> bool:
    jar = resolve_instance_by_name(instance_name, SERVER_DIR, "HytaleServer.jar")
    return bool(jar) and os.path.isfile(jar)


def is_running() -> bool:
    with _server_lock:
        if _starting:
            return True
        return any(p.process.poll() is None for p in _server_processes.values())


def is_starting(instance_name: str) -> bool:
    """True while a start (or the restart after exit code 8) is on its way up."""
    with _server_lock:
        return instance_name in _starting


def is_process_registered(instance_name: str) -> bool:
    """True while the instance has a process entry, including the moment after
    the process exited and before its worker has cleaned up (or relaunched it
    after exit code 8)."""
    with _server_lock:
        return instance_name in _server_processes


def get_running_command(instance_name: str) -> Optional[list[str]]:
    """The command line of the instance's running server process, else None."""
    with _server_lock:
        entry = _server_processes.get(instance_name)
        if entry is None or entry.process.poll() is not None:
            return None
        return list(entry.cmd)


def is_instance_running(instance_name: str) -> bool:
    with _server_lock:
        if instance_name in _starting:
            return True
        entry = _server_processes.get(instance_name)
        return entry is not None and entry.process.poll() is None


def get_uptime_seconds(instance_name: Optional[str] = None) -> Optional[float]:
    """Seconds since server process started. If instance_name given, that instance only."""
    with _server_lock:
        if instance_name:
            entry = _server_processes.get(instance_name)
            if entry and entry.process.poll() is None:
                return time.time() - entry.start_time
            return None
        # First running
        for entry in _server_processes.values():
            if entry.process.poll() is None:
                return time.time() - entry.start_time
    return None


def get_process_identity(instance_name: str) -> Optional[tuple[int, float]]:
    """(pid, start_time) of the instance's running process, else None. Changes
    when the server restarts (also the automatic restart after exit code 8)."""
    with _server_lock:
        entry = _server_processes.get(instance_name)
        if entry is None or entry.process.poll() is not None:
            return None
        return (entry.process.pid, entry.start_time)


def get_last_exit_info() -> tuple[Optional[float], Optional[int]]:
    """(timestamp_float, exit_code) of the last server exit, or (None, None)."""
    return (_last_exit_time, _last_exit_code)


def get_recent_output(instance_name: str) -> list[str]:
    """The last console lines of the instance's current or last server process."""
    with _server_lock:
        return list(_recent_output.get(instance_name, ()))


def get_per_instance_exit_info() -> dict[str, tuple[float, int]]:
    """Per-instance last exit info: {instance_name: (timestamp, exit_code)}."""
    return dict(_per_instance_exit)


def get_running_instance() -> Optional[str]:
    """First running instance name (for backward compat), or None."""
    with _server_lock:
        for name, entry in _server_processes.items():
            if entry.process.poll() is None:
                return name
    return None


def get_running_instances() -> list[str]:
    """All currently running instance names."""
    with _server_lock:
        return [n for n, e in _server_processes.items() if e.process.poll() is None]


def get_running_game_port(instance_name: Optional[str] = None) -> Optional[int]:
    """Game port of running server. If instance_name given, that instance; else first."""
    with _server_lock:
        if instance_name:
            entry = _server_processes.get(instance_name)
            if entry and entry.process.poll() is None:
                return entry.game_port
            return None
        for entry in _server_processes.values():
            if entry.process.poll() is None:
                return entry.game_port
    return None


def get_all_running_ports() -> dict[str, int]:
    """{instance_name: game_port} for all running servers."""
    with _server_lock:
        return {
            name: entry.game_port
            for name, entry in _server_processes.items()
            if entry.process.poll() is None
        }


def _get_psutil_process(entry: _ProcessEntry) -> "Optional[object]":
    """Get or create a persistent psutil.Process for CPU tracking."""
    if psutil is None:
        return None
    p = entry.psutil_process
    if p is not None:
        try:
            if p.is_running():
                return p
        except Exception:
            pass
    try:
        p = psutil.Process(entry.process.pid)
        p.cpu_percent(interval=None)  # prime it
        entry.psutil_process = p
        return p
    except Exception:
        return None


def get_resource_usage(
    instance_name: Optional[str] = None,
) -> tuple[Optional[float], Optional[float]]:
    """
    (ram_mb, cpu_percent) for the Java server process tree.
    Uses persistent psutil.Process objects so cpu_percent accumulates between polls.
    Includes all child processes (JVM may run as a child of the launcher on Windows).
    """
    entry = None
    with _server_lock:
        if instance_name:
            e = _server_processes.get(instance_name)
            if e and e.process.poll() is None:
                entry = e
        else:
            for e in _server_processes.values():
                if e.process.poll() is None:
                    entry = e
                    break
    if not entry:
        return (None, None)
    if psutil is None:
        return (None, None)
    p = _get_psutil_process(entry)
    if not p:
        return (None, None)
    try:
        mem = p.memory_info()
        total_rss = mem.rss or 0
        cpu = p.cpu_percent(interval=None)

        # Collect children and persist their psutil.Process objects so
        # cpu_percent returns meaningful deltas across polls.
        live_children: dict = {}
        try:
            for child_proc in p.children(recursive=True):
                cpid = child_proc.pid
                cached = entry.psutil_children.get(cpid)
                primed = False
                if cached is not None:
                    try:
                        if cached.is_running():
                            child_proc = cached
                            primed = True
                    except Exception:
                        pass
                if not primed:
                    try:
                        child_proc.cpu_percent(interval=None)  # prime; returns 0
                    except Exception:
                        pass
                live_children[cpid] = child_proc
                try:
                    total_rss += child_proc.memory_info().rss or 0
                    if primed:
                        cpu += child_proc.cpu_percent(interval=None)
                except (psutil.NoSuchProcess, psutil.AccessDenied):
                    pass
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            pass
        entry.psutil_children = live_children

        ram_mb = total_rss / (1024 * 1024)
        cores = psutil.cpu_count() or 1
        cpu_normalized = min(100, round(cpu / cores))
        return (int(round(ram_mb)), int(cpu_normalized))
    except (psutil.NoSuchProcess, psutil.AccessDenied, AttributeError):
        pass
    return (None, None)


def get_players() -> Optional[int]:
    """
    Current player count from Nitrado Query plugin.
    Returns None if server not running, plugins not installed, or query fails.
    """
    try:
        from services import nitrado_query

        return nitrado_query.query_players()
    except Exception:
        return None


_UTF8_STDIO_PROPS = ("-Dstdout.encoding=UTF-8", "-Dstderr.encoding=UTF-8")


def _build_java_cmd(
    instance_name: str, game_port: int, java_exe: str = "java"
) -> Optional[list[str]]:
    """
    Build java command with --bind for the given instance and port.
    ``java_exe`` is the resolved absolute path from utils.java (a bare "java" is only a fallback).
    Uses instance server settings for RAM limits and startup args if configured.
    Returns None if jar/assets not found.
    """
    from services.settings import get_root_dir

    root = get_root_dir()
    if not root or not instance_name:
        return None
    instance_dir = os.path.join(root, instance_name)
    server_dir = os.path.join(instance_dir, "Server")
    jar_path = os.path.join(server_dir, "HytaleServer.jar")
    assets_path = os.path.join(instance_dir, "Assets.zip")
    if not os.path.isfile(jar_path) or not os.path.isfile(assets_path):
        return None

    svc = get_instance_server_settings_for(instance_name)
    ram_min = svc.get("ram_min_gb")
    ram_max = svc.get("ram_max_gb")
    startup_args = list(svc.get("startup_args", []))

    aot = os.path.join(server_dir, "HytaleServer.aot")
    args = [java_exe]

    if ram_min is not None and ram_min > 0:
        args.extend([f"-Xms{ram_min}G"])
    if ram_max is not None and ram_max > 0:
        args.extend([f"-Xmx{ram_max}G"])

    if os.path.isfile(aot):
        args.extend(["-XX:AOTCache=HytaleServer.aot"])
    # The console reader decodes UTF-8. A piped JVM otherwise writes the
    # native encoding (the ANSI codepage on Windows), so non-ASCII text showed
    # as U+FFFD. Both properties exist since Java 19 (Hytale needs 25).
    # startup_args go after -jar (server arguments, not JVM options), so they
    # can't set these; always pass them.
    args.extend(_UTF8_STDIO_PROPS)
    args.extend(["-jar", "HytaleServer.jar"])
    if "--assets" not in startup_args:
        args.extend(["--assets", "../Assets.zip"])
    args.extend(["--bind", f"0.0.0.0:{game_port}", "--accept-early-plugins"])

    for a in startup_args:
        if a:
            args.extend(a.split())
    return args


def _replace_file(src: str, dst: str) -> None:
    """Copy src over dst atomically (copy to dst.new, then rename)."""
    tmp = dst + ".new"
    shutil.copy2(src, tmp)
    os.replace(tmp, dst)


def _apply_staged_update(
    instance_name: str, on_output: Optional[Callable[[str], None]] = None
) -> bool:
    staging_jar = resolve_instance_by_name(
        instance_name, "updater", "staging", "Server", "HytaleServer.jar"
    )
    if not os.path.isfile(staging_jar):
        return False

    if on_output:
        on_output("[Launcher] Applying staged update...")

    staging_server = resolve_instance_by_name(instance_name, "updater", "staging", "Server")
    server_dir = resolve_instance_by_name(instance_name, SERVER_DIR)

    _replace_file(staging_jar, os.path.join(server_dir, "HytaleServer.jar"))

    aot_src = os.path.join(staging_server, "HytaleServer.aot")
    if os.path.isfile(aot_src):
        _replace_file(aot_src, os.path.join(server_dir, "HytaleServer.aot"))

    licenses_src = os.path.join(staging_server, "Licenses")
    if os.path.isdir(licenses_src):
        licenses_dst = os.path.join(server_dir, "Licenses")
        if os.path.isdir(licenses_dst):
            shutil.rmtree(licenses_dst)
        shutil.copytree(licenses_src, licenses_dst)

    staging_root = resolve_instance_by_name(instance_name, "updater", "staging")
    inst_dir = resolve_instance_by_name(instance_name, "")
    for fname in ("Assets.zip", "start.bat", "start.sh"):
        src = os.path.join(staging_root, fname)
        if os.path.isfile(src):
            _replace_file(src, os.path.join(inst_dir, fname))

    shutil.rmtree(staging_root, ignore_errors=True)
    return True


_MAX_CONSECUTIVE_READ_ERRORS = 50


def _pump_console(
    stream,
    on_output: Optional[Callable[[str], None]],
    inst: str,
) -> None:
    """Forward each line of the server's stdout to *on_output* until EOF.

    This must keep draining the pipe for as long as the server runs: if the
    reader stops early, the JVM's stdout pipe fills and the server blocks on
    its next log write. So a failing callback (for example the event loop is
    already closed) drops that line, never the reader.
    """
    callback_failed = False
    read_errors = 0
    with _server_lock:
        recent = _recent_output.setdefault(inst, deque(maxlen=RECENT_OUTPUT_LINES))
    while True:
        try:
            line = stream.readline()
        except (OSError, ValueError):
            return  # pipe closed or broken: nothing more to read
        except Exception as exc:  # pragma: no cover - defensive
            read_errors += 1
            print(
                f"[server] Console read error for '{inst}': {exc}",
                file=sys.stderr,
                flush=True,
            )
            if read_errors >= _MAX_CONSECUTIVE_READ_ERRORS:
                return
            continue
        read_errors = 0
        if not line:
            return  # EOF: the process closed its stdout
        # deque.append is atomic; never let the crash report stop the drain.
        recent.append(line.rstrip("\n")[:_RECENT_LINE_MAX_CHARS])
        if on_output is None:
            continue
        try:
            on_output(line.rstrip("\n"))
        except Exception as exc:
            if not callback_failed:
                callback_failed = True
                print(
                    f"[server] Console callback failed for '{inst}'; "
                    f"dropping lines it cannot take: {exc}",
                    file=sys.stderr,
                    flush=True,
                )


def _notify_auto_restart(**kwargs) -> None:
    """Tell services/autorestart about a server exit. Never raises."""
    try:
        from services import autorestart

        autorestart.on_server_exit(**kwargs)
    except Exception as exc:
        print(f"[server] Auto-restart hook failed: {exc}", file=sys.stderr, flush=True)


def _hold_all_auto_restarts() -> None:
    """Stop All: no crash restart may bring any server back. Never raises."""
    try:
        from services import autorestart

        autorestart.hold_all("stopped")
    except Exception as exc:
        print(f"[server] Could not cancel auto-restarts: {exc}", file=sys.stderr, flush=True)


def _cancel_auto_restart(instance_name: str, reason: str) -> None:
    """Cancel a pending crash restart of the instance (manual start, stop). Never raises."""
    try:
        from services import autorestart

        autorestart.cancel(instance_name, reason=reason)
    except Exception as exc:
        print(f"[server] Could not cancel auto-restart: {exc}", file=sys.stderr, flush=True)


def start(
    instance_name: Optional[str] = None,
    on_output: Optional[Callable[[str], None]] = None,
    on_done: Optional[Callable[[int], None]] = None,
    auto_restart: bool = False,
) -> Optional[threading.Thread]:
    """Start server for instance. Uses active instance if instance_name not given.

    ``auto_restart`` is only set by services/autorestart for a restart after a
    crash. Any other start takes over: it cancels a pending crash restart and
    starts a new crash series.
    """
    inst = instance_name or get_active_instance()
    if not inst:
        if on_output:
            on_output("[Manager] No instance selected.")
        if on_done:
            on_done(-1)
        return None
    from services import autorestart

    with _server_lock:
        if inst in _starting or (
            inst in _server_processes and _server_processes[inst].process.poll() is None
        ):
            if on_output:
                on_output("[Manager] That instance is already running.")
            if on_done:
                on_done(-1)
            return None
        busy_op = get_instance_operation(inst)
        if busy_op is not None:
            # A scheduled backup copy, restore, delete or rename is working on
            # this instance's files; a JVM now would tear or corrupt them.
            if on_output:
                on_output(f"[Manager] {OPERATION_BUSY_MESSAGES.get(busy_op, busy_op)}")
            if on_done:
                on_done(-1)
            return None
        # Reserve the slot before any slow work so a double-click can't spawn
        # two JVMs on the same port/world.
        _starting.add(inst)
        _stop_requested.discard(inst)
        # Orders this run against auto-restart holds: a Stop, restore, delete...
        # after this point holds this run; one before it is lifted by it.
        run_stamp = autorestart.stamp()
    if not auto_restart:
        # Only an accepted start takes over (a refused duplicate must not reset
        # the crash count). Outside _server_lock: autorestart holds its own lock
        # while it calls start(); a restart firing now sees the instance starting.
        try:
            autorestart.on_manual_start(inst, run_stamp)
        except Exception as exc:
            print(f"[server] Auto-restart reset failed: {exc}", file=sys.stderr, flush=True)

    from services.nitrado_plugins import set_webserver_port_from_game
    from services.ports import assign_port_for_instance
    from services.settings import get_root_dir

    game_port, webserver_port = assign_port_for_instance(inst)
    root = get_root_dir()
    server_dir = os.path.join(root, inst, "Server") if root else resolve_instance(SERVER_DIR)
    set_webserver_port_from_game(server_dir, game_port, webserver_port)

    from utils.java import get_java_executable, get_java_status

    java_exe = get_java_executable()
    if not java_exe:
        with _server_lock:
            _starting.discard(inst)
        if on_output:
            on_output(f"[ERROR] {get_java_status()['message']}")
        if on_done:
            on_done(-1)
        return None

    start_cmd = _build_java_cmd(inst, game_port, java_exe)
    if not start_cmd:
        with _server_lock:
            _starting.discard(inst)
        if on_output:
            on_output("[ERROR] HytaleServer.jar or Assets.zip not found. Install or update first.")
        if on_done:
            on_done(-1)
        return None

    instance_dir = os.path.join(root, inst) if root else resolve_instance("")
    cwd = os.path.join(instance_dir, "Server")

    def _worker():
        global _last_exit_time, _last_exit_code
        rc = 0
        # For the crash check: did the last process actually run, when did it
        # start, and is it really gone (an exception can end this loop early).
        launched = False
        process_started: Optional[float] = None
        last_process: Optional[subprocess.Popen] = None
        stop_was_requested = False

        try:
            while True:
                launched = False
                if on_output:
                    on_output(f"[Launcher] Starting {inst} on port {game_port}...")
                    on_output(f"[Launcher] Running: {' '.join(start_cmd)}")

                creation_flags = 0
                if sys.platform == "win32":
                    creation_flags = getattr(
                        subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200
                    ) | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

                try:
                    # A relaunch after exit code 8 doesn't pass start()'s
                    # check: wait for a backup/restore holding the instance.
                    if get_instance_operation(inst) is not None:
                        if on_output:
                            on_output("[Launcher] Waiting for a backup of this server to finish...")
                        # Set membership read without _server_lock (lock order:
                        # _server_lock before _ops_lock); a stale read only
                        # delays noticing the Stop by one wait step.
                        if not wait_for_instance_operation(
                            inst,
                            timeout=OPERATION_WAIT_SECONDS,
                            cancelled=lambda: inst in _stop_requested,
                        ):
                            with _server_lock:
                                stop_asked = inst in _stop_requested
                            if on_output:
                                on_output(
                                    "[Launcher] Start cancelled: the server was asked to stop."
                                    if stop_asked
                                    else "[Launcher] Start cancelled: the backup did not finish."
                                )
                            rc = 0 if stop_asked else -1
                            break
                    # Inside the try so a failed copy (disk full, locked file)
                    # surfaces in the console instead of killing this thread.
                    applied_update = _apply_staged_update(inst, on_output)

                    with _server_lock:
                        cancelled = inst in _stop_requested
                    if cancelled:
                        # stop()/stop_all() ran while this start (or the
                        # restart after exit code 8) was still on its way up.
                        if on_output:
                            on_output("[Launcher] Start cancelled: the server was asked to stop.")
                        rc = 0
                        break

                    process = subprocess.Popen(
                        start_cmd,
                        cwd=cwd,
                        stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        text=True,
                        # Explicit, lossless-for-UTF-8 decoding. Without it Windows
                        # decodes with the locale codepage, and one undecodable
                        # byte raised UnicodeDecodeError and killed the reader.
                        encoding="utf-8",
                        errors="replace",
                        creationflags=creation_flags,
                        # No backend token / HSM_* vars: the JVM runs third-party mods.
                        env=child_env(),
                        # Own process group on POSIX: Ctrl-C in a dev terminal
                        # must not hit the JVM, and stop() can signal the tree.
                        start_new_session=(sys.platform != "win32"),
                    )
                    entry = _ProcessEntry(
                        process=process,
                        thread=threading.current_thread(),
                        start_time=time.time(),
                        game_port=game_port,
                        console_callback=on_output or (lambda _: None),
                        done_callback=on_done or (lambda _: None),
                        cmd=list(start_cmd),
                    )
                    with _server_lock:
                        _server_processes[inst] = entry
                        _starting.discard(inst)
                        _recent_output[inst] = deque(maxlen=RECENT_OUTPUT_LINES)
                    launched = True
                    process_started = entry.start_time
                    last_process = process
                    _write_running_registry()

                    if process.stdout:
                        _pump_console(process.stdout, on_output, inst)
                    rc = process.wait()
                except FileNotFoundError:
                    if on_output:
                        on_output(
                            "[ERROR] Could not run Java. Install Java 25+ from https://adoptium.net"
                        )
                    rc = -1
                    break
                except Exception as exc:
                    if on_output:
                        on_output(f"[ERROR] {exc}")
                    rc = -1
                    break
                finally:
                    with _server_lock:
                        _server_processes.pop(inst, None)
                        if rc == 8 and inst not in _stop_requested:
                            # Restarting: stay "starting" from the same lock
                            # hold, so nothing (a scheduled backup copy) sees
                            # the instance stopped in between.
                            _starting.add(inst)
                    _write_running_registry()

                if rc == 8:
                    with _server_lock:
                        if inst in _stop_requested:
                            # User pressed Stop; don't resurrect the server just
                            # because the JVM used its restart-for-update code.
                            break
                        _starting.add(inst)
                    # Reserved first, then the hold check (outside _server_lock,
                    # autorestart's lock comes first): a restore, delete, rename
                    # or mod change that saw the server not running between the
                    # exit and this point holds it, and the JVM stays down.
                    try:
                        held = autorestart.is_held(inst, run_stamp)
                    except Exception as exc:
                        print(f"[server] Hold check failed: {exc}", file=sys.stderr, flush=True)
                        held = False
                    if held:
                        with _server_lock:
                            _starting.discard(inst)
                        if on_output:
                            on_output(
                                "[Launcher] Not restarting for the update: the server was "
                                "stopped or its files are being changed."
                            )
                        break
                    if on_output:
                        on_output("[Launcher] Server requested restart for update. Restarting...")
                    continue

                if rc != 0 and applied_update:
                    if on_output:
                        on_output("")
                        on_output(f"[Launcher] ERROR: Server exited with code {rc} after update.")
                break
        finally:
            with _server_lock:
                # Read before discarding: a requested stop (even one that ended
                # in a force-kill with a non-zero code) is never a crash.
                stop_was_requested = inst in _stop_requested
                _starting.discard(inst)
                _stop_requested.discard(inst)
                _last_exit_time = time.time()
                _last_exit_code = rc
                _per_instance_exit[inst] = (_last_exit_time, rc)
        if on_done:
            on_done(rc)
        _notify_auto_restart(
            instance_name=inst,
            exit_code=rc,
            launched=launched,
            process_gone=last_process is not None and last_process.poll() is not None,
            uptime_seconds=(time.time() - process_started) if process_started else 0.0,
            stop_requested=stop_was_requested,
            was_auto_restart=auto_restart,
            log_tail=get_recent_output(inst),
            on_output=on_output,
            on_done=on_done,
            run_stamp=run_stamp,
        )

    th = threading.Thread(target=_worker, daemon=True)
    th.start()
    return th


def send_command(text: str, instance_name: Optional[str] = None) -> bool:
    """Send text to server stdin. If instance_name None, use active instance."""
    inst = instance_name or get_active_instance()
    with _server_lock:
        entry = _server_processes.get(inst) if inst else None
        if not entry or entry.process.poll() is not None or not entry.process.stdin:
            return False
        proc = entry.process
        if text.strip().lower().lstrip("/") == "stop":
            # A `stop` typed in the console is a requested stop too: the exit
            # that follows is not a crash (and not an exit-code-8 restart).
            # It stays marked until this run ends. Hytale's /stop always shuts
            # down (StopCommand -> shutdownServer), so it is only "ignored" by
            # a hung server, which the user then stops anyway; a crash of that
            # same run is then not restarted, which is the safe side.
            _stop_requested.add(inst)
    try:
        proc.stdin.write(text)
        proc.stdin.flush()
        return True
    except (OSError, BrokenPipeError):
        return False


def get_stop_timeout(instance_name: Optional[str]) -> float:
    """Seconds stop() waits for this instance to save and exit before killing it."""
    configured = None
    if instance_name:
        try:
            configured = get_instance_server_settings_for(instance_name).get("stop_timeout_seconds")
        except Exception:
            configured = None
    seconds = clamp_stop_timeout(configured)
    return seconds if seconds is not None else DEFAULT_STOP_TIMEOUT_SECONDS


def get_stop_progress(instance_name: str) -> Optional[tuple[float, float]]:
    """(elapsed_seconds, timeout_seconds) while a stop is in progress, else None."""
    with _server_lock:
        job = _stop_jobs.get(instance_name)
        if job is None:
            return None
        return (max(0.0, time.monotonic() - job.started), job.timeout)


def _manager_line(entry: _ProcessEntry, text: str) -> None:
    """Show a manager message in the server's console (best-effort)."""
    try:
        entry.console_callback(text)
    except Exception:
        pass


def _kill_process_tree(proc: subprocess.Popen) -> None:
    """Force-kill the server and its children. Can lose unsaved world data."""
    try:
        pid = proc.pid
        if sys.platform == "win32" and pid:
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True,
                timeout=5,
                env=child_env(),
            )
        else:
            import signal as _signal

            # Signal the whole process group (start.sh wrappers spawn the JVM
            # as a child; terminating only the wrapper orphans the server).
            try:
                os.killpg(os.getpgid(pid), _signal.SIGTERM)
            except (OSError, ProcessLookupError):
                proc.terminate()
            try:
                proc.wait(timeout=4)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(os.getpgid(pid), _signal.SIGKILL)
                except (OSError, ProcessLookupError):
                    proc.kill()
    except (OSError, subprocess.TimeoutExpired):
        try:
            proc.kill()
        except OSError:
            pass
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass


def stop(
    instance_name: Optional[str] = None,
    timeout: Optional[float] = None,
    force: bool = False,
) -> bool:
    """Stop a server and wait until its process is gone.

    Sends `stop` on stdin, then waits up to the graceful timeout (``timeout``,
    else get_stop_timeout) for the server to save the world and exit, and
    returns as soon as it does. Only a server still running after that is
    killed. ``force=True`` kills right away: only for an explicit user "Force
    stop now".

    A call while a stop for the instance is already running joins it: no
    second `stop`, no restarted clock, and no kill of its own unless forced.

    Returns True when the process is confirmed gone.
    """
    inst = instance_name or get_active_instance()
    if not inst:
        return True
    # A stop also means "don't bring it back": cancel a pending crash restart.
    _cancel_auto_restart(inst, "stopped")
    # Settings I/O stays outside _server_lock.
    graceful = float(timeout) if timeout is not None else get_stop_timeout(inst)
    starting_deadline = time.monotonic() + STARTING_WAIT_SECONDS
    while True:
        with _server_lock:
            # Mark first, even with no process: the rc==8 auto-restart and a
            # start still on its way up both check this and stand down.
            _stop_requested.add(inst)
            entry = _server_processes.get(inst)
            if entry is not None and entry.process.poll() is None:
                proc = entry.process
                job = _stop_jobs.get(inst)
                owner = job is None
                if owner:
                    job = _StopJob(started=time.monotonic(), timeout=graceful)
                    _stop_jobs[inst] = job
                break
            if inst not in _starting:
                return True
        # Starting: the start is cancelled before launch, or the process
        # registers and is stopped like any other.
        if time.monotonic() >= starting_deadline:
            return False
        time.sleep(0.05)

    if not owner:
        if force:
            _manager_line(entry, "[Manager] Force-stopping the server now (requested by user).")
            _kill_process_tree(proc)
        # The owner's wait is bounded by its timeout plus the kill phase.
        remaining = job.timeout - (time.monotonic() - job.started)
        job.done.wait(timeout=max(0.0, remaining) + KILL_GRACE_SECONDS)
        return proc.poll() is not None

    try:
        if force:
            _manager_line(entry, "[Manager] Force-stopping the server now (requested by user).")
            _kill_process_tree(proc)
        else:
            _manager_line(
                entry,
                f"[Manager] Stopping: waiting up to {int(job.timeout)} s for the server to save and exit...",
            )
            send_command("stop\n", inst)
            try:
                # One deadline for everyone: joiners count from job.started too.
                proc.wait(timeout=max(0.0, job.started + job.timeout - time.monotonic()))
            except subprocess.TimeoutExpired:
                pass
            if proc.poll() is None:
                _manager_line(
                    entry,
                    f"[Manager] The server did not stop within {int(job.timeout)} s; "
                    "forcing it to stop. Unsaved progress may be lost.",
                )
                _kill_process_tree(proc)
    finally:
        with _server_lock:
            if _stop_jobs.get(inst) is job:
                del _stop_jobs[inst]
            if _server_processes.get(inst) is entry and proc.poll() is not None:
                _server_processes.pop(inst, None)
        job.done.set()
    return proc.poll() is not None


def request_stop(
    instance_name: Optional[str] = None,
    timeout: Optional[float] = None,
    force: bool = False,
) -> bool:
    """Start stop() in the background and return at once (the UI polls
    status for progress). False when the instance isn't running or starting."""
    inst = instance_name or get_active_instance()
    if inst:
        # Also for a crashed server waiting for its restart: Stop cancels that.
        _cancel_auto_restart(inst, "stopped")
    with _server_lock:
        entry = _server_processes.get(inst) if inst else None
        if not entry or entry.process.poll() is not None:
            if not inst or inst not in _starting:
                return False
        elif inst in _stop_jobs and not force:
            return True  # already stopping; that stop carries on
        # Mark now, not when the thread runs, so an rc==8 exit or a start
        # still on its way up can't (re)launch the server in between.
        _stop_requested.add(inst)
    threading.Thread(
        target=stop,
        kwargs={"instance_name": inst, "timeout": timeout, "force": force},
        name=f"stop-{inst}",
        daemon=True,
    ).start()
    return True


def _instances_to_stop() -> list[str]:
    """Running servers plus ones still starting (or restarting after exit
    code 8), so stopping everything can't leave one coming up afterwards."""
    with _server_lock:
        names = [n for n, e in _server_processes.items() if e.process.poll() is None]
        names += [n for n in _starting if n not in names]
    return names


def request_stop_all(timeout: Optional[float] = None, force: bool = False) -> list[str]:
    """request_stop() for every running or starting server. Returns the names
    asked to stop. Also cancels every pending crash restart, of any server."""
    _hold_all_auto_restarts()
    return [
        name
        for name in _instances_to_stop()
        if request_stop(instance_name=name, timeout=timeout, force=force)
    ]


def stop_all(timeout: Optional[float] = None, force: bool = False) -> bool:
    """Stop all running (and starting) servers in parallel and wait for every
    one of them, so N servers take about one graceful timeout, not N.
    Returns True when every process is confirmed gone. Also cancels every
    pending crash restart, of any server, first."""
    _hold_all_auto_restarts()
    names = _instances_to_stop()
    if not names:
        return True
    results: dict[str, bool] = {}

    def _one(name: str) -> None:
        try:
            results[name] = stop(instance_name=name, timeout=timeout, force=force)
        except Exception as exc:
            results[name] = False
            print(f"[server] Stopping '{name}' failed: {exc}", file=sys.stderr, flush=True)

    threads = [
        threading.Thread(target=_one, args=(name,), name=f"stop-{name}", daemon=True)
        for name in names
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return all(results.get(name, False) for name in names)
