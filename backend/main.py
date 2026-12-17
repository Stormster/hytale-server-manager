"""
Hytale Server Manager – FastAPI backend.
Runs as a sidecar process, started by Tauri.
"""

import argparse

# Capture stderr to in-memory buffer for debug log collection (when SSE fails)
from utils.log_buffer import install_stderr_tee

install_stderr_tee()
import contextlib
import os
import socket
import sys
import threading
import time


def parse_args():
    parser = argparse.ArgumentParser(description="Hytale Server Manager Backend")
    parser.add_argument("--port", type=int, default=21342, help="Port to listen on")
    parser.add_argument(
        "--auth-token",
        type=str,
        default=None,
        help="Token required on API requests (Tauri sets HYTALE_BACKEND_TOKEN instead)",
    )
    parser.add_argument(
        "--root-dir",
        type=str,
        default=None,
        help="Pre-seed the root servers directory in settings (dev convenience)",
    )
    parser.add_argument(
        "--reload",
        action="store_true",
        help="Auto-reload on file changes (dev only)",
    )
    return parser.parse_args()


PARENT_PID_ENV = "HSM_PARENT_PID"


def _set_linux_parent_death_signal() -> None:
    """Linux, frozen build only: ask the kernel to SIGTERM us when our parent dies.

    In the PyInstaller onefile build our parent is the bootloader, and Tauri's
    kill (SIGKILL) reaches only that, so without this we'd be orphaned. Limited
    to the frozen build because the signal fires when the parent *thread* that
    spawned us exits, and the bootloader is single-threaded; from source we're
    spawned by a Tauri thread and the watchdog covers it instead.
    """
    if not sys.platform.startswith("linux") or not getattr(sys, "frozen", False):
        return
    try:
        import ctypes
        import signal

        PR_SET_PDEATHSIG = 1
        try:
            libc = ctypes.CDLL("libc.so.6", use_errno=True)
        except OSError:
            libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(PR_SET_PDEATHSIG, int(signal.SIGTERM), 0, 0, 0) != 0:
            raise OSError(ctypes.get_errno(), "prctl(PR_SET_PDEATHSIG) failed")
    except Exception as e:
        print(f"[Backend] Could not set parent-death signal: {e}", file=sys.stderr, flush=True)


def _make_parent_gone_check(app_pid: int, initial_ppid: int):
    """Return a callable that is True once the app (*app_pid*) is gone or our
    direct parent changed from *initial_ppid* (the onefile bootloader died).

    Never compares process start times: psutil derives them from the boot
    time in wall-clock terms on some versions, so an NTP step or a resume
    from suspend would read as "the app was replaced" and stop every game
    server while the app is open. On Linux a pidfd refers to that exact
    process (no PID reuse, no clock); elsewhere we probe the PID.
    """
    pidfd = None
    if hasattr(os, "pidfd_open"):
        try:
            pidfd = os.pidfd_open(app_pid)
        except ProcessLookupError:
            return lambda: True  # already gone
        except OSError:
            pidfd = None  # kernel < 5.3 or similar: fall back to the PID probe

    poller = None
    if pidfd is not None:
        import select

        poller = select.poll()  # not select(): fine with fds above FD_SETSIZE
        poller.register(pidfd, select.POLLIN)

    def app_alive() -> bool:
        if poller is not None:
            # A pidfd becomes readable when the process exits.
            return not poller.poll(0)
        if sys.platform == "win32":
            # os.kill(pid, 0) would send CTRL_C_EVENT here. The watchdog is
            # off on Windows; this branch only serves the tests.
            try:
                import psutil

                return psutil.pid_exists(app_pid)
            except Exception:
                return True
        try:
            os.kill(app_pid, 0)
            return True
        except ProcessLookupError:
            return False
        except OSError:
            return True  # EPERM: it exists

    def gone() -> bool:
        return os.getppid() != initial_ppid or not app_alive()

    return gone


def _start_parent_watchdog(initial_ppid: int) -> None:
    """POSIX: exit (via our SIGTERM handler) once the app that started us is gone.

    Tauri passes its PID in HSM_PARENT_PID. We stop when that process is gone
    (crash, restart) or when our direct parent changes (the onefile bootloader
    was killed). Not on Windows, where the app's kill-on-close Job Object does
    this. Without the env var (backend run by hand) nothing changes.
    """
    if sys.platform == "win32":
        return
    raw = os.environ.get(PARENT_PID_ENV, "").strip()
    if not raw.isdigit():
        return
    gone = _make_parent_gone_check(int(raw), initial_ppid)

    def watch() -> None:
        import signal

        while not gone():
            time.sleep(1.0)
        try:
            print("[Backend] Manager app is gone; shutting down.", file=sys.stderr, flush=True)
        except Exception:
            pass  # the app's end of the pipe may be gone; never skip the signal
        # Before main() installs _terminate this just ends the process, which
        # is right: no game server can have been started yet.
        os.kill(os.getpid(), signal.SIGTERM)

    threading.Thread(target=watch, name="parent-watchdog", daemon=True).start()


_terminating = False


def _terminate(_sig, _frame) -> None:
    """SIGTERM/SIGINT: stop the game servers we spawned, then exit.

    Runs once. On frozen Linux a second SIGTERM is the normal case (the
    parent-death signal, then the watchdog about a second later). Re-entering
    stop_all while the outer call holds services.server's non-reentrant lock
    would deadlock the main thread before it ever reached os._exit.
    """
    global _terminating
    if _terminating:
        return
    _terminating = True
    try:
        try:
            from services import autorestart

            autorestart.shutdown()  # no crash restart may start while we stop
        except Exception:
            pass
        from services import server as server_svc

        server_svc.stop_all()
    finally:
        os._exit(0)


def _install_terminate_handler() -> None:
    try:
        import signal

        signal.signal(signal.SIGTERM, _terminate)
        signal.signal(signal.SIGINT, _terminate)
    except (ValueError, OSError):
        pass  # not on main thread / unsupported platform


def find_free_port(start: int) -> int:
    """Find a free TCP port starting from *start*."""
    for port in range(start, start + 100):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind(("127.0.0.1", port))
                return port
        except OSError:
            continue
    raise RuntimeError(f"No free port found in range {start}-{start + 99}")


def create_app():
    # Pre-seed root_dir from env (used when running under uvicorn reload subprocess)
    root_dir = os.environ.get("HYTALE_ROOT_DIR")
    if root_dir:
        from services.settings import get_root_dir, set_root_dir

        if not get_root_dir():
            set_root_dir(os.path.abspath(root_dir))

    from fastapi import FastAPI
    from fastapi.middleware.cors import CORSMiddleware

    from api.addon_routes import router as addon_router
    from api.auth import router as auth_router
    from api.backup_schedule import router as backup_schedule_router
    from api.backups import router as backups_router
    from api.config_files import router as config_router
    from api.debug_routes import router as debug_router
    from api.info import router as info_router
    from api.instances import router as instances_router
    from api.metrics import router as metrics_router
    from api.mods import router as mods_router
    from api.server import router as server_router
    from api.settings_routes import router as settings_router
    from api.updater import router as updater_router
    from api.upnp_routes import router as upnp_router
    from auth_middleware import BackendAuthMiddleware

    remote_enabled = os.environ.get("HSM_ENABLE_REMOTE", "").strip() == "1"
    if remote_enabled:
        from api.remote_routes import router as remote_router

    @contextlib.asynccontextmanager
    async def lifespan(app):
        try:
            from services import server as server_svc

            server_svc.reconcile_orphaned_servers()
        except Exception as e:
            print(f"[Backend] Orphan reconciliation failed: {e}", file=sys.stderr, flush=True)
        try:
            from utils import java as java_util

            # Probing Java takes seconds on some machines; do it now, not on the first Start.
            java_util.prewarm()
        except Exception as e:
            print(f"[Backend] Java prewarm failed: {e}", file=sys.stderr, flush=True)
        try:
            from plugin_loader import run_experimental_startup_hooks

            await run_experimental_startup_hooks()
        except Exception as e:
            print(
                f"[Backend] Experimental addon startup hooks failed: {e}",
                file=sys.stderr,
                flush=True,
            )
        try:
            from services import backup_schedule

            backup_schedule.start_scheduler()
        except Exception as e:
            print(f"[Backend] Backup scheduler did not start: {e}", file=sys.stderr, flush=True)
        try:
            from services import metrics

            metrics.start_sampler()
        except Exception as e:
            print(f"[Backend] Metrics sampler did not start: {e}", file=sys.stderr, flush=True)
        # "Start when the manager opens": only when the Tauri shell asked for it,
        # i.e. the first backend of this app process, never a crash respawn.
        autostart_task = None
        try:
            from services import startup_autostart

            if startup_autostart.claim_first_boot():
                import asyncio

                from api.server import run_startup_autostart

                autostart_task = asyncio.create_task(run_startup_autostart())
        except Exception as e:
            print(f"[Backend] Server autostart did not run: {e}", file=sys.stderr, flush=True)
        yield
        if autostart_task is not None and not autostart_task.done():
            autostart_task.cancel()
        # No crash restart may start a server while we stop them all.
        try:
            from services import autorestart

            autorestart.shutdown()
        except Exception as e:
            print(f"[Backend] Auto-restart shutdown failed: {e}", file=sys.stderr, flush=True)
        # No new scheduled backup may start while the servers are stopping.
        try:
            from services import backup_schedule

            backup_schedule.stop_scheduler()
        except Exception as e:
            print(f"[Backend] Backup scheduler did not stop: {e}", file=sys.stderr, flush=True)
        # Shutdown: stop any game servers we spawned so they aren't orphaned
        # (POSIX) or hard-killed by Tauri's job object (Windows) mid-write.
        try:
            from services import server as server_svc

            server_svc.stop_all()
        except Exception as e:
            print(f"[Backend] Failed to stop servers on shutdown: {e}", file=sys.stderr, flush=True)
        # After stop_all: the sampler's join must not eat into the servers'
        # graceful-stop time (with nothing running its tick returns at once).
        try:
            from services import metrics

            metrics.stop_sampler()
        except Exception as e:
            print(f"[Backend] Metrics sampler did not stop: {e}", file=sys.stderr, flush=True)

    app = FastAPI(title="Hytale Server Manager Backend", lifespan=lifespan)

    # CORS: Tauri webview origins, the Vite dev origin when run from source, plus
    # HSM_ALLOWED_ORIGINS (see cors_origins.py). Token auth is still primary.
    # No credentials: the frontend sends the token in a header, never cookies.
    from cors_origins import allowed_origins

    app.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_origins(),
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.add_middleware(BackendAuthMiddleware)

    app.include_router(server_router, prefix="/api/server", tags=["server"])
    app.include_router(updater_router, prefix="/api/updater", tags=["updater"])
    app.include_router(backups_router, prefix="/api/backups", tags=["backups"])
    app.include_router(
        backup_schedule_router, prefix="/api/backup-schedule", tags=["backup-schedule"]
    )
    app.include_router(config_router, prefix="/api/config", tags=["config"])
    app.include_router(auth_router, prefix="/api/auth", tags=["auth"])
    app.include_router(info_router, prefix="/api", tags=["info"])
    app.include_router(settings_router, prefix="/api", tags=["settings"])
    app.include_router(upnp_router, prefix="/api/upnp", tags=["upnp"])
    app.include_router(instances_router, prefix="/api/instances", tags=["instances"])
    app.include_router(mods_router, prefix="/api/mods", tags=["mods"])
    app.include_router(metrics_router, prefix="/api/metrics", tags=["metrics"])
    app.include_router(debug_router, prefix="/api/debug", tags=["debug"])
    app.include_router(addon_router)
    if remote_enabled:
        app.include_router(remote_router)

    # Load Experimental addon if present (addons/experimental_addon.whl or .pyz)
    try:
        from plugin_loader import load_experimental_addon

        if load_experimental_addon(app):
            pass  # Experimental addon routes/features now registered
    except Exception as e:
        import traceback

        print(
            f"[Backend] Experimental addon load failed: {e}\n{traceback.format_exc()}",
            file=sys.stderr,
            flush=True,
        )

    @app.get("/api/health")
    async def health():
        return {"ok": True}

    return app


# Before the slow app import below (30 s+ with an addon wheel): if the app dies
# while we start, the parent-death signal and the watchdog's parent check
# must already cover it.
_STARTUP_PPID = os.getppid()
if __name__ == "__main__" and os.environ.get(PARENT_PID_ENV, "").strip():
    _set_linux_parent_death_signal()
    _start_parent_watchdog(_STARTUP_PPID)

# Module-level app for uvicorn "main:app" (required for --reload)
app = create_app()


def main():
    args = parse_args()
    # Before uvicorn starts (its lifespan stops orphaned servers, and game
    # servers can start as soon as it serves), so any SIGTERM from here on
    # stops game servers cleanly instead of killing us mid-write.
    _install_terminate_handler()

    # Auth token: set by Tauri (env) or --auth-token. Without one we refuse to start,
    # unless HSM_DEV_NO_AUTH=1 is set on a source (non-frozen) run.
    from auth_middleware import resolve_startup_token, set_expected_token

    token = resolve_startup_token(args.auth_token)
    set_expected_token(token)
    if token:
        # Also export it so a --reload worker subprocess (which re-imports
        # main:app without running main()) still enforces auth.
        os.environ["HYTALE_BACKEND_TOKEN"] = token

    # Optionally pre-seed root_dir for dev convenience (pass to reload subprocess via env)
    if args.root_dir:
        os.environ["HYTALE_ROOT_DIR"] = os.path.abspath(args.root_dir)
        from services.settings import get_root_dir, set_root_dir

        if not get_root_dir():
            set_root_dir(os.path.abspath(args.root_dir))

    port = find_free_port(args.port)
    import uvicorn

    def run_server():
        # Run uvicorn in a loop so one unhandled exception (e.g. in a request handler)
        # does not exit the whole process – same process keeps serving (was not an issue in 2.6.1
        # before threading; now the server thread exiting would cause main() to return and process exit).
        while True:
            try:
                if args.reload:
                    uvicorn.run(
                        "main:app",
                        host="127.0.0.1",
                        port=port,
                        log_level="warning",
                        reload=True,
                        access_log=False,
                    )
                else:
                    uvicorn.run(
                        app,
                        host="127.0.0.1",
                        port=port,
                        log_level="warning",
                        # No access log: SSE URLs carry ?token= (see auth_middleware).
                        access_log=False,
                    )
            except Exception as e:
                import traceback

                print(
                    f"[Backend] Uvicorn exited with error: {e}\n{traceback.format_exc()}",
                    file=sys.stderr,
                    flush=True,
                )
                time.sleep(1)
                continue
            break

    # Start uvicorn in a thread so we can wait for the port to be open before signalling
    t = threading.Thread(target=run_server, daemon=False)
    t.start()

    # Only signal Tauri when the server is actually listening (avoids race on slow startup)
    ready = False
    for _ in range(100):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                pass
            ready = True
            break
        except OSError:
            time.sleep(0.05)

    if ready:
        try:
            print(f"BACKEND_READY:{port}", flush=True)
        except OSError:
            # The app went away during startup (BrokenPipeError: Python
            # ignores SIGPIPE). Returning would leave the non-daemon uvicorn
            # thread running as an orphan.
            os._exit(1)
    else:
        try:
            print("BACKEND_FAILED: server did not start in time", file=sys.stderr, flush=True)
        finally:
            # sys.exit only raises in this thread; the non-daemon uvicorn thread
            # would keep a half-alive process around that Tauri can't use.
            os._exit(1)

    t.join()


if __name__ == "__main__":
    main()
