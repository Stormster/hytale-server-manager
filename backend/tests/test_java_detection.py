"""Java detection: version parsing, search order, highest >= 25 wins, and
status messages. Fake `java` executables are shell/batch scripts."""

import os
import stat
import sys

import pytest

import utils.java as java

ON_WIN = sys.platform == "win32"


def make_java(home, version: str, ):
    """Create <home>/bin/java that prints a `java -version` banner to stderr."""
    bin_dir = home / "bin"
    bin_dir.mkdir(parents=True)
    if ON_WIN:
        exe = bin_dir / "java.exe"
        # Copy of the Python interpreter can't fake output; use a wrapper via probe patching.
        exe.write_bytes(b"MZ")
    else:
        exe = bin_dir / "java"
        exe.write_text(f'#!/bin/sh\necho \'openjdk version "{version}" 2025-01-01\' >&2\n')
        exe.chmod(exe.stat().st_mode | stat.S_IEXEC)
    return str(exe)


@pytest.fixture
def fake_probe(monkeypatch):
    """Replace probe_java with a table path -> version string (works on any OS)."""
    table: dict[str, str] = {}

    def probe(path):
        v = table.get(path)
        return java.parse_java_version(f'openjdk version "{v}"') if v else None

    monkeypatch.setattr(java, "probe_java", probe)
    monkeypatch.setattr(java, "_configured_java_path", lambda: "")
    java.clear_cache()
    yield table
    java.clear_cache()


@pytest.mark.parametrize(
    "output, expected",
    [
        ('openjdk version "25" 2025-09-16\nOpenJDK Runtime', (25, "25")),
        ('openjdk version "25.0.1" 2025-10-21 LTS', (25, "25.0.1")),
        ('java version "1.8.0_392"\nJava(TM) SE', (8, "1.8.0_392")),
        ('openjdk version "21.0.5" 2024-10-15', (21, "21.0.5")),
        ('openjdk version "26-ea" 2026-03-17', (26, "26-ea")),
        ("openjdk 25 2025-09-16", (25, "25")),
        ("", None),
        ("command not found", None),
    ],
)
def test_parse_java_version(output, expected):
    assert java.parse_java_version(output) == expected


@pytest.mark.skipif(ON_WIN, reason="uses a shell script as fake java")
def test_probe_reads_stderr_of_real_script(tmp_path):
    exe = make_java(tmp_path / "jdk", "25.0.1")
    assert java.probe_java(exe) == (25, "25.0.1")


def test_probe_missing_binary_is_none(tmp_path):
    assert java.probe_java(str(tmp_path / "nope")) is None


def _touch(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"")
    return str(path)


def test_candidate_order_configured_then_java_home_then_path_then_folders(tmp_path, monkeypatch):
    exe = "java"
    cfg = _touch(tmp_path / "cfg" / "bin" / exe)
    jh = _touch(tmp_path / "jh" / "bin" / exe)
    on_path = _touch(tmp_path / "pathdir" / exe)
    sdk = _touch(tmp_path / "home" / ".sdkman" / "candidates" / "java" / "25.0.1-tem" / "bin" / exe)
    jdks = _touch(tmp_path / "home" / ".jdks" / "temurin-25" / "bin" / exe)

    monkeypatch.setattr(java.shutil, "which", lambda name, path=None: on_path)
    got = java.candidate_paths(
        configured=str(tmp_path / "cfg"),  # a java home is accepted too
        platform="linux",
        environ={"JAVA_HOME": str(tmp_path / "jh"), "PATH": "x"},
        home_dir=str(tmp_path / "home"),
    )
    assert got[:3] == [cfg, jh, on_path]
    assert got[3:] == [sdk, jdks]


def test_candidate_configured_executable_path_and_dedupe(tmp_path, monkeypatch):
    jh = _touch(tmp_path / "jh" / "bin" / "java")
    monkeypatch.setattr(java.shutil, "which", lambda name, path=None: jh)
    got = java.candidate_paths(
        configured=jh, platform="linux", environ={"JAVA_HOME": str(tmp_path / "jh")},
        home_dir=str(tmp_path / "empty"),
    )
    assert got == [jh]


def test_windows_uses_exe_and_program_files(tmp_path, monkeypatch):
    pf = tmp_path / "Program Files"
    adopt = _touch(pf / "Eclipse Adoptium" / "jdk-25.0.1" / "bin" / "java.exe")
    ms = _touch(pf / "Microsoft" / "jdk-25.0.1" / "bin" / "java.exe")
    zulu = _touch(pf / "Zulu" / "zulu-25" / "bin" / "java.exe")
    oracle = _touch(pf / "Java" / "jdk-25" / "bin" / "java.exe")
    for var in ("ProgramW6432", "ProgramFiles(x86)"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("ProgramFiles", str(pf))
    monkeypatch.setattr(java.shutil, "which", lambda name, path=None: None)
    got = java.candidate_paths(platform="win32", environ={}, home_dir=str(tmp_path))
    assert got == [adopt, oracle, ms, zulu]
    assert all(p.endswith("java.exe") for p in got)


def test_picks_highest_version_at_least_25(tmp_path, monkeypatch, fake_probe):
    a = _touch(tmp_path / "a" / "java")
    b = _touch(tmp_path / "b" / "java")
    c = _touch(tmp_path / "c" / "java")
    fake_probe.update({a: "21.0.5", b: "25.0.1", c: "26"})
    monkeypatch.setattr(java, "candidate_paths", lambda **kw: [a, b, c])
    status = java.detect_java()
    assert status["ok"] and status["path"] == c and status["major"] == 26
    assert status["message"] == f"Java 26 ({c})"


def test_tie_keeps_search_order(tmp_path, monkeypatch, fake_probe):
    a = _touch(tmp_path / "a" / "java")
    b = _touch(tmp_path / "b" / "java")
    fake_probe.update({a: "25.0.1", b: "25.0.2"})
    monkeypatch.setattr(java, "candidate_paths", lambda **kw: [a, b])
    assert java.detect_java()["path"] == a


def test_too_old_gives_clear_message(tmp_path, monkeypatch, fake_probe):
    a = _touch(tmp_path / "a" / "java")
    fake_probe[a] = "21.0.5"
    monkeypatch.setattr(java, "candidate_paths", lambda **kw: [a])
    status = java.detect_java()
    assert not status["ok"]
    assert status["message"] == f"Java 25+ required, found 21 ({a})"


def test_not_found(monkeypatch, fake_probe):
    monkeypatch.setattr(java, "candidate_paths", lambda **kw: [])
    status = java.detect_java()
    assert not status["ok"] and status["path"] is None
    assert "not found" in status["message"].lower()


def test_cache_and_refresh(tmp_path, monkeypatch, fake_probe):
    a = _touch(tmp_path / "a" / "java")
    fake_probe[a] = "25.0.1"
    calls = []

    def cands(**kw):
        calls.append(1)
        return [a]

    monkeypatch.setattr(java, "candidate_paths", cands)
    java.get_java_status()
    java.get_java_status()
    assert len(calls) == 1
    java.get_java_status(refresh=True)
    assert len(calls) == 2


def test_cached_path_that_vanished_is_rescanned(tmp_path, monkeypatch, fake_probe):
    a = _touch(tmp_path / "a" / "java")
    b = _touch(tmp_path / "b" / "java")
    fake_probe.update({a: "25.0.1", b: "25.0.2"})
    order = [[a], [b]]
    monkeypatch.setattr(java, "candidate_paths", lambda **kw: order.pop(0))
    assert java.get_java_executable() == a
    os.remove(a)
    assert java.get_java_executable() == b


def test_get_java_executable_rechecks_when_missing(tmp_path, monkeypatch, fake_probe):
    a = _touch(tmp_path / "a" / "java")
    fake_probe[a] = "25.0.1"
    results = [[], [a]]
    monkeypatch.setattr(java, "candidate_paths", lambda **kw: results.pop(0))
    assert java.get_java_executable() == a  # first scan empty, forced re-scan finds it


def test_launch_uses_resolved_path(monkeypatch, tmp_path):
    import services.server as server_svc
    import services.settings as settings

    sd = tmp_path / "app"
    sd.mkdir()
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(sd))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(sd / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)
    root = tmp_path / "servers"
    (root / "I" / "Server").mkdir(parents=True)
    (root / "I" / "Server" / "HytaleServer.jar").write_bytes(b"j")
    (root / "I" / "Assets.zip").write_bytes(b"z")
    settings.set_root_dir(str(root))
    cmd = server_svc._build_java_cmd("I", 5520, "/opt/jdk-25/bin/java")
    assert cmd[0] == "/opt/jdk-25/bin/java"
