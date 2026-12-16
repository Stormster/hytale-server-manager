"""The backend must not outlive the app that started it.

main.py has two mechanisms: a watchdog thread (POSIX) that SIGTERMs us when
the app's PID (HSM_PARENT_PID) is gone or our parent changed, and on frozen
Linux builds prctl(PR_SET_PDEATHSIG). The POSIX tests run real processes:
a stand-in "app", an optional middle process playing the onefile bootloader,
and a backend child that imports main and records the SIGTERM it receives.
"""

import os
import signal
import site
import subprocess
import sys
import textwrap
import threading
import time
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
posix_only = pytest.mark.skipif(sys.platform == "win32", reason="POSIX process semantics")
linux_only = pytest.mark.skipif(not sys.platform.startswith("linux"), reason="prctl is Linux-only")


def _sleeper() -> subprocess.Popen:
    return subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])


def _import_main():
    # main.py builds the FastAPI app at import; that's fine for these checks.
    sys.path.insert(0, str(BACKEND_DIR))
    import main

    return main


# -- the liveness check (all platforms) ----------------------------------------


def test_gone_check_tracks_app_process():
    main = _import_main()
    app = _sleeper()
    try:
        gone = main._make_parent_gone_check(app.pid, os.getppid())
        assert gone() is False
        app.kill()
        app.wait(10)
        assert gone() is True
    finally:
        if app.poll() is None:
            app.kill()


def test_gone_check_detects_parent_change():
    main = _import_main()
    gone = main._make_parent_gone_check(os.getpid(), os.getppid() + 1)
    assert gone() is True


def test_watchdog_is_off_without_env(monkeypatch):
    main = _import_main()
    monkeypatch.delenv(main.PARENT_PID_ENV, raising=False)
    before = {t.name for t in threading.enumerate()}
    main._start_parent_watchdog(os.getppid())
    assert "parent-watchdog" not in {t.name for t in threading.enumerate()} - before


# -- real processes (POSIX) ------------------------------------------------------

_CHILD = textwrap.dedent(
    """
    import os, signal, sys, time
    marker, mode = sys.argv[1], sys.argv[2]
    sys.path.insert(0, {backend!r})

    def on_term(*_):
        with open(marker, "w") as f:
            f.write("TERM")
        os._exit(0)

    signal.signal(signal.SIGTERM, on_term)
    if mode == "pdeathsig":
        sys.frozen = True  # the prctl path is limited to frozen builds
    import main
    if mode == "pdeathsig":
        main._set_linux_parent_death_signal()
    else:
        main._start_parent_watchdog(main._STARTUP_PPID)
    with open(marker + ".ready", "w") as f:
        f.write(str(os.getpid()))
    time.sleep(60)
    """
).format(backend=str(BACKEND_DIR))

# Plays the onefile bootloader: starts the backend child, then just waits.
_MIDDLE = textwrap.dedent(
    """
    import subprocess, sys, time
    subprocess.Popen([sys.executable, "-c", sys.argv[1], sys.argv[2], sys.argv[3]])
    time.sleep(120)
    """
)


def _wait_for(path: Path, timeout: float) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists():
            return True
        time.sleep(0.05)
    return False


def _kill_pid_file(path: Path) -> None:
    try:
        os.kill(int(path.read_text()), signal.SIGKILL)
    except (OSError, ValueError):
        pass


@posix_only
def test_backend_exits_when_app_process_dies(tmp_path):
    marker = tmp_path / "term"
    app = _sleeper()
    env = dict(os.environ, HSM_PARENT_PID=str(app.pid))
    child = subprocess.Popen([sys.executable, "-c", _CHILD, str(marker), "watchdog"], env=env)
    try:
        assert _wait_for(Path(str(marker) + ".ready"), 30)
        time.sleep(1.5)
        assert not marker.exists(), "watchdog fired while the app was alive"
        app.kill()
        app.wait(10)
        assert _wait_for(marker, 10), "backend did not get SIGTERM after the app died"
        child.wait(10)
    finally:
        for p in (app, child):
            if p.poll() is None:
                p.kill()


@posix_only
def test_backend_exits_when_its_parent_dies(tmp_path):
    # App (this test process) stays alive; only the "bootloader" dies.
    marker = tmp_path / "term"
    env = dict(os.environ, HSM_PARENT_PID=str(os.getpid()))
    middle = subprocess.Popen(
        [sys.executable, "-c", _MIDDLE, _CHILD, str(marker), "watchdog"], env=env
    )
    ready = Path(str(marker) + ".ready")
    try:
        assert _wait_for(ready, 30)
        middle.kill()  # SIGKILL, like CommandChild::kill on the bootloader
        middle.wait(10)
        assert _wait_for(marker, 10), "backend outlived its parent"
    finally:
        if middle.poll() is None:
            middle.kill()
        if ready.exists() and not marker.exists():
            _kill_pid_file(ready)


@linux_only
def test_pdeathsig_delivers_sigterm_when_parent_is_killed(tmp_path):
    marker = tmp_path / "term"
    env = dict(os.environ, HSM_PARENT_PID=str(os.getpid()))
    middle = subprocess.Popen(
        [sys.executable, "-c", _MIDDLE, _CHILD, str(marker), "pdeathsig"], env=env
    )
    ready = Path(str(marker) + ".ready")
    try:
        assert _wait_for(ready, 30)
        middle.kill()
        middle.wait(10)
        # The kernel signals at once; well under the watchdog's 1 s poll.
        assert _wait_for(marker, 3), "no parent-death signal"
    finally:
        if middle.poll() is None:
            middle.kill()
        if ready.exists() and not marker.exists():
            _kill_pid_file(ready)


# -- review follow-ups -------------------------------------------------------------


def test_wall_clock_step_does_not_read_as_app_gone(monkeypatch):
    # psutil derives create_time from the wall-clock boot time on some versions:
    # an NTP step or resume shifts it. The check must not depend on it.
    psutil = pytest.importorskip("psutil")
    main = _import_main()
    calls = {"n": 0}

    def stepping_create_time(self):
        calls["n"] += 1
        return 1_700_000_000.0 + calls["n"]  # +1.0 s on every call

    monkeypatch.setattr(psutil.Process, "create_time", stepping_create_time)
    monkeypatch.setattr(psutil, "boot_time", lambda: 1_700_000_000.0 + calls["n"])
    app = _sleeper()
    try:
        gone = main._make_parent_gone_check(app.pid, os.getppid())
        for _ in range(5):
            assert gone() is False
    finally:
        app.kill()
        app.wait(10)


def test_terminate_runs_once_even_when_reentered(monkeypatch):
    main = _import_main()
    import services.server as server_svc

    class Exited(Exception):
        pass

    def fake_exit(code):
        raise Exited(code)

    stops = []

    def stop_all():
        stops.append(1)
        # A second SIGTERM arriving while the first holds the server lock.
        with server_svc._server_lock:
            main._terminate(signal.SIGTERM, None)

    monkeypatch.setattr(main, "_terminating", False)
    monkeypatch.setattr(main.os, "_exit", fake_exit)
    monkeypatch.setattr(server_svc, "stop_all", stop_all)

    result = {}

    def run():
        try:
            main._terminate(signal.SIGTERM, None)
        except Exited as e:
            result["code"] = e.args[0]

    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(10)
    assert not t.is_alive(), "re-entered _terminate deadlocked"
    assert result == {"code": 0}
    assert stops == [1]


def _backend_env(tmp_path, **extra):
    # Own settings dir: the real backend's startup reconciles (and stops)
    # servers listed in running_servers.json, so never point it at real data.
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    env = dict(os.environ, HOME=str(home), APPDATA=str(home), PYTHONDONTWRITEBYTECODE="1")
    env.pop("HSM_PARENT_PID", None)
    # The backend refuses to start without an auth token (auth_middleware).
    env["HYTALE_BACKEND_TOKEN"] = "watchdog-test-token"
    # Moving HOME/APPDATA hides the user site-packages; keep deps importable.
    user_site = site.getusersitepackages()
    if os.path.isdir(user_site):
        env["PYTHONPATH"] = os.pathsep.join(p for p in (user_site, env.get("PYTHONPATH")) if p)
    env.update(extra)
    return env


def test_backend_exits_if_ready_cannot_be_written(tmp_path):
    # The app vanished during startup: our stdout pipe has no reader. The
    # READY print fails, and the backend must exit, not idle as an orphan.
    err_path = tmp_path / "stderr.txt"
    with open(err_path, "wb") as err:
        proc = subprocess.Popen(
            [sys.executable, "main.py", "--port", "29110"],
            cwd=str(BACKEND_DIR),
            env=_backend_env(tmp_path),
            stdout=subprocess.PIPE,
            stderr=err,
        )
    proc.stdout.close()
    try:
        assert proc.wait(60) == 1
    finally:
        if proc.poll() is None:
            proc.kill()
    # It got as far as the READY print and exited there, not on some error.
    assert "Traceback" not in err_path.read_text(errors="replace")


@posix_only
def test_watchdog_covers_startup_before_ready(tmp_path):
    app = _sleeper()
    proc = subprocess.Popen(
        [sys.executable, "main.py", "--port", "29120"],
        cwd=str(BACKEND_DIR),
        env=_backend_env(tmp_path, HSM_PARENT_PID=str(app.pid)),
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    try:
        app.kill()  # dies while the backend is still importing
        app.wait(10)
        proc.wait(30)
    finally:
        for p in (app, proc):
            if p.poll() is None:
                p.kill()
        proc.stdout.close()
