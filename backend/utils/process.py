"""
Subprocess helpers that run commands in background threads and stream
output back through callbacks.
"""

import os
import subprocess
import sys
import threading
from collections.abc import Callable, Mapping
from typing import Optional

# Hide console window on Windows when spawning child processes (e.g. Hytale downloader)
_CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0

# Backend-only variables never passed to child processes. The game server runs
# third-party mods, and with the backend token they could drive the whole API.
# HSM_* covers HSM_PARENT_PID (the backend's watchdog), HSM_DEV_LICENSE_KEY and
# the backend's own config flags; no child process reads any of them.
_STRIPPED_ENV_NAMES = frozenset({"HYTALE_BACKEND_TOKEN"})
_STRIPPED_ENV_PREFIXES = ("HSM_",)


def child_env(
    base: Optional[Mapping[str, str]] = None,
    *,
    frozen: Optional[bool] = None,
    platform: Optional[str] = None,
) -> dict[str, str]:
    """Environment for a child process: the backend's environment without its
    secrets, and (frozen Linux build) without PyInstaller's library path.

    Every subprocess the backend starts must pass ``env=child_env()``.
    """
    env = dict(os.environ if base is None else base)
    for key in list(env):
        upper = key.upper()  # Windows env names are case-insensitive
        if upper in _STRIPPED_ENV_NAMES or upper.startswith(_STRIPPED_ENV_PREFIXES):
            del env[key]

    frozen = getattr(sys, "frozen", False) if frozen is None else frozen
    platform = sys.platform if platform is None else platform
    if frozen and platform.startswith("linux"):
        # The PyInstaller bootloader points LD_LIBRARY_PATH at its extraction dir;
        # java, xdg-open and the downloader must not load our bundled libraries.
        # PyInstaller's documented recipe: restore the saved original, or unset it.
        original = env.get("LD_LIBRARY_PATH_ORIG")
        if original is not None:
            env["LD_LIBRARY_PATH"] = original
        else:
            env.pop("LD_LIBRARY_PATH", None)
    return env


def run_in_thread(
    cmd: list[str],
    cwd: str,
    on_output: Optional[Callable[[str], None]] = None,
    on_done: Optional[Callable[[int], None]] = None,
    *,
    shell: bool = False,
    creationflags: int | None = None,
    on_start: Optional[Callable[[subprocess.Popen], None]] = None,
) -> threading.Thread:
    flags = creationflags if creationflags is not None else _CREATION_FLAGS

    def _worker():
        try:
            proc = subprocess.Popen(
                cmd,
                cwd=cwd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                shell=shell,
                creationflags=flags,
                env=child_env(),
            )
            if on_start:
                on_start(proc)
            if on_output and proc.stdout:
                for line in proc.stdout:
                    on_output(line.rstrip("\n"))
            returncode = proc.wait()
        except FileNotFoundError:
            if on_output:
                on_output(f"[ERROR] Command not found: {cmd[0]}")
            returncode = -1
        except Exception as exc:
            if on_output:
                on_output(f"[ERROR] {exc}")
            returncode = -1
        if on_done:
            on_done(returncode)

    t = threading.Thread(target=_worker, daemon=True)
    t.start()
    return t


def run_capture(
    cmd: list[str],
    cwd: str,
    *,
    timeout: int = 30,
    shell: bool = False,
) -> tuple[int, str]:
    try:
        result = subprocess.run(
            cmd,
            cwd=cwd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout,
            shell=shell,
            creationflags=_CREATION_FLAGS,
            env=child_env(),
        )
        return result.returncode, result.stdout.strip()
    except subprocess.TimeoutExpired:
        return -1, "[ERROR] Command timed out."
    except FileNotFoundError:
        return -1, f"[ERROR] Command not found: {cmd[0]}"
    except Exception as exc:
        return -1, f"[ERROR] {exc}"
