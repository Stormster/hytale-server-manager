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
from collections.abc import Mapping, Sequence
from typing import Optional

from utils.process import child_env

REQUIRED_JAVA_MAJOR = 25
_CACHE_TTL_S = 300

_CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0

_VERSION_RE = re.compile(r'version\s+"([^"]+)"')
_BARE_VERSION_RE = re.compile(r"^(?:openjdk|java)\s+(\d[\w.+\-]*)", re.IGNORECASE | re.MULTILINE)

_NOT_FOUND_MSG = "Java not found. Install Java 25+ from https://adoptium.net"

_lock = threading.Lock()  # guards _cache, _cached_at, _refreshing
_detect_lock = threading.Lock()  # one detection at a time
_refreshing = False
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


LINUX_SYSTEM_GLOBS = ("/usr/lib/jvm/*", "/opt/*jdk*")


def _home_candidates(
    home_dir: str, platform: str, system_globs: Optional[Sequence[str]] = None
) -> list[str]:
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
        roots = LINUX_SYSTEM_GLOBS if system_globs is None else system_globs
        patterns += [
            roots[0] if roots else None,
            os.path.join(home_dir, ".sdkman", "candidates", "java", "*"),
            os.path.join(home_dir, ".jdks", "*"),
            *roots[1:],
        ]
        patterns = [p for p in patterns if p]
    homes: list[str] = []
    for pat in patterns:
        homes.extend(sorted(glob.glob(pat)))
    return homes


def candidate_groups(
    *,
    configured: str = "",
    platform: Optional[str] = None,
    environ: Optional[Mapping[str, str]] = None,
    home_dir: Optional[str] = None,
    system_globs: Optional[Sequence[str]] = None,
) -> list[list[str]]:
    """Existing java executables as ``[configured, JAVA_HOME, PATH, folders]``.

    Duplicates (same real file, e.g. /usr/bin/java and default-java symlinks)
    appear once, in the earliest group that has them. ``system_globs`` replaces the
    built-in Linux /usr/lib/jvm and /opt patterns (tests pass ``()``).
    """
    platform = sys.platform if platform is None else platform
    environ = os.environ if environ is None else environ
    home_dir = os.path.expanduser("~") if home_dir is None else home_dir
    exe = _exe_name(platform)

    seen: set[str] = set()

    def group(paths: Sequence[Optional[str]]) -> list[str]:
        out: list[str] = []
        for path in paths:
            if not path or not os.path.isfile(path):
                continue
            real = os.path.normcase(os.path.realpath(path))
            if real in seen:
                continue
            seen.add(real)
            out.append(path)
        return out

    configured = (configured or "").strip()
    cfg = []
    if configured:
        # Either the executable itself or a Java home directory.
        cfg.append(
            configured if os.path.isfile(configured) else os.path.join(configured, "bin", exe)
        )
    java_home = (environ.get("JAVA_HOME") or "").strip()
    jh = [os.path.join(java_home, "bin", exe)] if java_home else []
    on_path = [shutil.which("java", path=environ.get("PATH"))]
    folders: list[str] = []
    for home in _home_candidates(home_dir, platform, system_globs):
        folders.append(os.path.join(home, "bin", exe))
        # macOS-style bundles and some Windows layouts nest one level deeper.
        folders.append(os.path.join(home, "Contents", "Home", "bin", exe))
    return [group(cfg), group(jh), group(on_path), group(folders)]


def candidate_paths(**kwargs) -> list[str]:
    """Flat, ordered, de-duplicated list of :func:`candidate_groups`."""
    return [p for g in candidate_groups(**kwargs) for p in g]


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


def _is_early_access(version: str) -> bool:
    return bool(re.search(r"(^|[-.+])ea\b", version, re.IGNORECASE))


def _found_entry(path: str, probed: tuple[int, str]) -> dict:
    return {"path": path, "major": probed[0], "version": probed[1]}


def detect_java() -> dict:
    """Search for Java and return a status dict (no caching)::

        {ok, path, version, major, message, found: [{path, major, version}, ...]}

    An explicit choice wins: the configured path, then JAVA_HOME, then PATH, as
    soon as one of them is Java >= 25. Only if none qualifies are the install
    folders scanned, and there the highest release build wins (early-access
    builds only if nothing else qualifies). ``ok`` False means no Java 25+;
    ``message`` then says not found or too old.
    """
    found: list[dict] = []
    groups = candidate_groups(configured=_configured_java_path())
    chosen: Optional[dict] = None

    for group in groups[:3]:
        for path in group:
            probed = probe_java(path)
            if probed:
                entry = _found_entry(path, probed)
                found.append(entry)
                if probed[0] >= REQUIRED_JAVA_MAJOR:
                    chosen = entry
                    break
        if chosen:
            break

    if not chosen:
        folder_found = []
        for path in groups[3]:
            probed = probe_java(path)
            if probed:
                folder_found.append(_found_entry(path, probed))
        found.extend(folder_found)
        good = [j for j in folder_found if j["major"] >= REQUIRED_JAVA_MAJOR]
        if good:
            # max() keeps the earliest on ties, so search order wins.
            chosen = max(good, key=lambda j: (not _is_early_access(j["version"]), j["major"]))

    if chosen:
        return {
            "ok": True,
            "path": chosen["path"],
            "version": chosen["version"],
            "major": chosen["major"],
            "message": f"Java {chosen['version']} ({chosen['path']})",
            "found": found,
        }
    if found:
        top = max(found, key=lambda j: j["major"])
        return {
            "ok": False,
            "path": top["path"],
            "version": top["version"],
            "major": top["major"],
            "message": f"Java {REQUIRED_JAVA_MAJOR}+ required, found {top['major']} ({top['path']})",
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


def _usable(cached: Optional[dict]) -> bool:
    """A cached good result whose java still exists (an uninstalled JDK must not be launched)."""
    return bool(cached and cached.get("ok") and os.path.isfile(cached["path"]))


def _fresh(cached: Optional[dict], age: float) -> bool:
    return cached is not None and age <= _CACHE_TTL_S and (not cached["ok"] or _usable(cached))


def _refresh_in_background() -> None:
    """Re-detect on a daemon thread, at most one at a time. Never raises."""
    global _refreshing
    with _lock:
        if _refreshing:
            return
        _refreshing = True

    def run() -> None:
        global _refreshing
        try:
            get_java_status(refresh=True)
        except Exception as exc:
            print(f"[java] Background detection failed: {exc}", file=sys.stderr, flush=True)
        finally:
            with _lock:
                _refreshing = False

    threading.Thread(target=run, name="java-detect", daemon=True).start()


def get_java_status(refresh: bool = False, allow_stale: bool = False) -> dict:
    """Cached :func:`detect_java`. ``refresh=True`` forces a new search.

    ``allow_stale`` is for the Start path: probing every candidate with
    ``java -version`` takes seconds on a machine with a slow virus scanner, so an
    expired but still valid result is returned at once and re-detected in the
    background (the next call sees the new answer).
    """
    global _cache, _cached_at
    with _lock:
        cached, age = _cache, time.time() - _cached_at
    if not refresh:
        if _fresh(cached, age):
            return cached  # type: ignore[return-value]
        if allow_stale and _usable(cached):
            _refresh_in_background()
            return cached  # type: ignore[return-value]
    with _detect_lock:
        with _lock:
            current, current_age = _cache, time.time() - _cached_at
        # Another caller may have finished a detection while this one waited.
        if not refresh and _fresh(current, current_age):
            return current  # type: ignore[return-value]
        result = detect_java()
        with _lock:
            _cache = result
            _cached_at = time.time()
        return result


def clear_cache() -> None:
    global _cache
    with _lock:
        _cache = None


def prewarm() -> None:
    """Detect Java on a background thread (backend startup) so the first Start finds it cached."""
    _refresh_in_background()


def get_java_executable() -> Optional[str]:
    """Absolute path of a usable Java 25+, or None."""
    status = get_java_status(allow_stale=True)
    if not status["ok"]:
        # Maybe Java was installed since the last check.
        status = get_java_status(refresh=True)
    return status["path"] if status["ok"] else None


def check_java(refresh: bool = False) -> tuple[bool, str]:
    """``(ok, message)`` for display, e.g. ``Java 25.0.1 (/usr/lib/jvm/...)``."""
    status = get_java_status(refresh=refresh)
    return status["ok"], status["message"]
