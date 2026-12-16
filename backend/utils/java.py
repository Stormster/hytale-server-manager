"""
Java detection utility.

Hytale servers need Java 25+. A desktop-launched app (AppImage, .deb, Windows
shortcut) doesn't read shell profiles, so PATH alone misses SDKMAN, ~/.jdks
and similar installs. We probe, in order: a user-configured path (settings
``java_path``), JAVA_HOME, PATH, then well-known install folders, and pick the
highest version that is >= REQUIRED_JAVA_MAJOR.
"""

import glob
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from typing import Mapping, Optional

from utils.process import child_env

REQUIRED_JAVA_MAJOR = 25
_CACHE_TTL_S = 300

_CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0

_VERSION_RE = re.compile(r'version\s+"([^"]+)"')
_BARE_VERSION_RE = re.compile(r"^(?:openjdk|java)\s+(\d[\w.+\-]*)", re.IGNORECASE | re.MULTILINE)

_NOT_FOUND_MSG = "Java not found. Install Java 25+ from https://adoptium.net"

_lock = threading.Lock()
_cache: Optional[dict] = None
_cached_at = 0.0


def parse_java_version(output: str) -> Optional[tuple[int, str]]:
    """Parse ``java -version`` output. Returns ``(major, version_string)`` or None.

    Handles ``"25"``, ``"25.0.1"``, ``"1.8.0_392"`` (major 8) and the
    ``openjdk 25 2025-09-16`` banner some builds print without quotes.
    """
    m = _VERSION_RE.search(output or "") or _BARE_VERSION_RE.search(output or "")
    if not m:
        return None
    version = m.group(1)
    parts = re.split(r"[._+\-]", version)
    try:
        major = int(parts[0])
        if major == 1 and len(parts) > 1:
            major = int(parts[1])
    except ValueError:
        return None
    return major, version


def _exe_name(platform: str) -> str:
    return "java.exe" if platform == "win32" else "java"


def _home_candidates(home_dir: str, platform: str) -> list[str]:
    """Java home directories (containing bin/java) from well-known install folders."""
    patterns: list[str] = []
    if platform == "win32":
        for var in ("ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"):
            base = os.environ.get(var)
            if not base:
                continue
            patterns += [
                os.path.join(base, "Eclipse Adoptium", "*"),
                os.path.join(base, "Java", "*"),
                os.path.join(base, "Microsoft", "jdk*"),
                os.path.join(base, "Zulu", "*"),
            ]
    elif platform.startswith("linux"):
        patterns += [
            "/usr/lib/jvm/*",
            os.path.join(home_dir, ".sdkman", "candidates", "java", "*"),
            os.path.join(home_dir, ".jdks", "*"),
            "/opt/*jdk*",
        ]
    homes: list[str] = []
    for pat in patterns:
        homes.extend(sorted(glob.glob(pat)))
    return homes


def candidate_paths(
    *,
    configured: str = "",
    platform: Optional[str] = None,
    environ: Optional[Mapping[str, str]] = None,
    home_dir: Optional[str] = None,
) -> list[str]:
    """Existing java executables in search order (duplicates removed)."""
    platform = sys.platform if platform is None else platform
    environ = os.environ if environ is None else environ
    home_dir = os.path.expanduser("~") if home_dir is None else home_dir
    exe = _exe_name(platform)

    found: list[str] = []

    def add(path: Optional[str]) -> None:
        if path and os.path.isfile(path) and path not in found:
            found.append(path)

    configured = (configured or "").strip()
    if configured:
        # Either the executable itself or a Java home directory.
        add(configured if os.path.isfile(configured) else os.path.join(configured, "bin", exe))

    java_home = (environ.get("JAVA_HOME") or "").strip()
    if java_home:
        add(os.path.join(java_home, "bin", exe))

    add(shutil.which("java", path=environ.get("PATH")))

    for home in _home_candidates(home_dir, platform):
        add(os.path.join(home, "bin", exe))
        # macOS-style bundles and some Windows layouts nest one level deeper.
        add(os.path.join(home, "Contents", "Home", "bin", exe))
    return found


def probe_java(path: str) -> Optional[tuple[int, str]]:
    """Run ``<path> -version``. Returns ``(major, version_string)`` or None."""
    try:
        result = subprocess.run(
            [path, "-version"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
            timeout=10,
            creationflags=_CREATION_FLAGS,
            env=child_env(),
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    return parse_java_version(result.stdout or "")


def _configured_java_path() -> str:
    try:
        from services import settings

        return str(settings.load().get("java_path") or "")
    except Exception:
        return ""


def detect_java() -> dict:
    """Search for Java and return a status dict (no caching)::

        {ok, path, version, major, message, found: [{path, major, version}, ...]}

    ``ok`` is True when a Java >= 25 exists; ``path``/``version`` then describe
    the highest one. Otherwise ``message`` says why (not found / too old).
    """
    found: list[dict] = []
    for path in candidate_paths(configured=_configured_java_path()):
        probed = probe_java(path)
        if probed:
            found.append({"path": path, "major": probed[0], "version": probed[1]})

    good = [j for j in found if j["major"] >= REQUIRED_JAVA_MAJOR]
    if good:
        # max() keeps the earliest candidate on ties, so search order wins.
        best = max(good, key=lambda j: j["major"])
        return {
            "ok": True,
            "path": best["path"],
            "version": best["version"],
            "major": best["major"],
            "message": f"Java {best['version']} ({best['path']})",
            "found": found,
        }
    if found:
        top = max(found, key=lambda j: j["major"])
        return {
            "ok": False,
            "path": top["path"],
            "version": top["version"],
            "major": top["major"],
            "message": (
                f"Java {REQUIRED_JAVA_MAJOR}+ required, found {top['major']} ({top['path']})"
            ),
            "found": found,
        }
    return {
        "ok": False,
        "path": None,
        "version": None,
        "major": None,
        "message": _NOT_FOUND_MSG,
        "found": found,
    }


def get_java_status(refresh: bool = False) -> dict:
    """Cached :func:`detect_java`. ``refresh=True`` forces a new search."""
    global _cache, _cached_at
    with _lock:
        stale = _cache is None or (time.time() - _cached_at) > _CACHE_TTL_S
        # A cached JDK that was uninstalled must not be launched.
        if not stale and _cache and _cache.get("ok") and not os.path.isfile(_cache["path"]):
            stale = True
        if refresh or stale:
            _cache = detect_java()
            _cached_at = time.time()
        return _cache


def clear_cache() -> None:
    global _cache
    with _lock:
        _cache = None


def get_java_executable() -> Optional[str]:
    """Absolute path of a usable Java 25+, or None."""
    status = get_java_status()
    if not status["ok"]:
        # Maybe Java was installed since the last check.
        status = get_java_status(refresh=True)
    return status["path"] if status["ok"] else None


def check_java(refresh: bool = False) -> tuple[bool, str]:
    """``(ok, message)`` for display, e.g. ``Java 25.0.1 (/usr/lib/jvm/...)``."""
    status = get_java_status(refresh=refresh)
    return status["ok"], status["message"]
