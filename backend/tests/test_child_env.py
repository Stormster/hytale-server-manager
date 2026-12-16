"""Child processes must not inherit the backend's secrets or PyInstaller's library path."""

import ast
import json
import sys
import threading
from pathlib import Path

import pytest

from utils.process import child_env, run_capture, run_in_thread

BACKEND_DIR = Path(__file__).resolve().parent.parent

BASE = {
    "PATH": "/usr/bin",
    "HYTALE_ROOT_DIR": "/srv/hytale",
    "HYTALE_BACKEND_TOKEN": "secret-token",
    "HSM_PARENT_PID": "1234",
    "HSM_DEV_LICENSE_KEY": "license",
    "HSM_DEV_NO_AUTH": "1",
    "Hsm_Mixed_Case": "x",
}


def test_strips_token_and_hsm_vars():
    env = child_env(BASE, frozen=False, platform="win32")
    assert "HYTALE_BACKEND_TOKEN" not in env
    assert not [k for k in env if k.upper().startswith("HSM_")]
    assert env["PATH"] == "/usr/bin"
    assert env["HYTALE_ROOT_DIR"] == "/srv/hytale"


def test_does_not_mutate_the_base():
    base = dict(BASE)
    child_env(base, frozen=False, platform="linux")
    assert base == BASE


def test_defaults_to_os_environ(monkeypatch):
    monkeypatch.setenv("HYTALE_BACKEND_TOKEN", "live-token")
    monkeypatch.setenv("HSM_PARENT_PID", "42")
    monkeypatch.setenv("CHILD_ENV_KEEP", "yes")
    env = child_env()
    assert "HYTALE_BACKEND_TOKEN" not in env
    assert "HSM_PARENT_PID" not in env
    assert env["CHILD_ENV_KEEP"] == "yes"


# --- LD_LIBRARY_PATH (frozen Linux build) ----------------------------------------------


def test_frozen_linux_restores_original_library_path():
    env = child_env(
        {"LD_LIBRARY_PATH": "/tmp/_MEIabc", "LD_LIBRARY_PATH_ORIG": "/opt/lib"},
        frozen=True,
        platform="linux",
    )
    assert env["LD_LIBRARY_PATH"] == "/opt/lib"


def test_frozen_linux_without_original_drops_library_path():
    env = child_env({"LD_LIBRARY_PATH": "/tmp/_MEIabc"}, frozen=True, platform="linux")
    assert "LD_LIBRARY_PATH" not in env


@pytest.mark.parametrize("frozen,platform", [(False, "linux"), (True, "win32"), (True, "darwin")])
def test_library_path_untouched_elsewhere(frozen, platform):
    env = child_env({"LD_LIBRARY_PATH": "/keep"}, frozen=frozen, platform=platform)
    assert env["LD_LIBRARY_PATH"] == "/keep"


# --- Real child processes ---------------------------------------------------------------

_DUMP_ENV = [sys.executable, "-c", "import json, os; print(json.dumps(sorted(os.environ)))"]


def _parse_env_keys(output: str) -> set[str]:
    line = [ln for ln in output.splitlines() if ln.startswith("[")][-1]
    return {k.upper() for k in json.loads(line)}


def test_run_capture_child_has_no_token(monkeypatch, tmp_path):
    monkeypatch.setenv("HYTALE_BACKEND_TOKEN", "live-token")
    monkeypatch.setenv("HSM_PARENT_PID", "42")
    code, out = run_capture(_DUMP_ENV, str(tmp_path))
    assert code == 0, out
    keys = _parse_env_keys(out)
    assert "HYTALE_BACKEND_TOKEN" not in keys
    assert "HSM_PARENT_PID" not in keys
    assert "PATH" in keys


def test_run_in_thread_child_has_no_token(monkeypatch, tmp_path):
    monkeypatch.setenv("HYTALE_BACKEND_TOKEN", "live-token")
    lines: list[str] = []
    done = threading.Event()
    run_in_thread(_DUMP_ENV, str(tmp_path), on_output=lines.append, on_done=lambda _rc: done.set())
    assert done.wait(30)
    assert "HYTALE_BACKEND_TOKEN" not in _parse_env_keys("\n".join(lines))


# --- Every spawn site uses child_env() ------------------------------------------------

_SPAWN_FUNCS = {"Popen", "run", "call", "check_call", "check_output"}


def _spawn_calls_without_child_env():
    missing = []
    for path in BACKEND_DIR.rglob("*.py"):
        rel = path.relative_to(BACKEND_DIR)
        if rel.parts[0] in ("tests", "build", "dist", "addons") or ".venv" in rel.parts:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
                continue
            owner = node.func.value
            is_subprocess = (
                isinstance(owner, ast.Name)
                and owner.id == "subprocess"
                and node.func.attr in _SPAWN_FUNCS
            )
            is_asyncio = (
                isinstance(owner, ast.Name)
                and owner.id == "asyncio"
                and node.func.attr.startswith("create_subprocess")
            )
            if not (is_subprocess or is_asyncio):
                continue
            env_kw = next((k for k in node.keywords if k.arg == "env"), None)
            ok = (
                env_kw is not None
                and isinstance(env_kw.value, ast.Call)
                and getattr(env_kw.value.func, "id", None) == "child_env"
            )
            if not ok:
                missing.append(f"{rel}:{node.lineno}")
    return missing


def test_every_subprocess_call_passes_child_env():
    assert _spawn_calls_without_child_env() == []


def test_guard_finds_the_known_spawn_sites():
    """The guard must actually see the spawn sites (JVM, open-path, netsh, ...)."""
    count = 0
    for rel in (
        "services/server.py",
        "utils/process.py",
        "api/info.py",
        "api/settings_routes.py",
        "utils/java.py",
    ):
        tree = ast.parse((BACKEND_DIR / rel).read_text(encoding="utf-8"))
        count += sum(
            1
            for n in ast.walk(tree)
            if isinstance(n, ast.Call)
            and isinstance(n.func, ast.Attribute)
            and getattr(n.func.value, "id", None) == "subprocess"
            and n.func.attr in _SPAWN_FUNCS
        )
    assert count >= 9
