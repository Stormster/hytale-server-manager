"""Console reader tests: the reader thread must survive undecodable output and
failing callbacks, and must keep draining stdout so the server never blocks
on a full pipe. Uses a small Python child in place of the JVM."""

import sys
import textwrap
import threading

import pytest

import services.nitrado_plugins as nitrado
import services.ports as ports
import services.server as server_svc
import services.settings as settings
import utils.java as java_util

INSTANCE = "Console"


@pytest.fixture
def fake_server(monkeypatch, tmp_path):
    settings_dir = tmp_path / "appdata" / "HytaleServerManager"
    settings_dir.mkdir(parents=True)
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)

    root = tmp_path / "servers"
    (root / INSTANCE / "Server").mkdir(parents=True)
    settings.set_root_dir(str(root))
    settings.set_active_instance(INSTANCE)

    monkeypatch.setattr(ports, "assign_port_for_instance", lambda name: (5520, 5620))
    monkeypatch.setattr(nitrado, "set_webserver_port_from_game", lambda *a, **k: None)

    def use_script(source: str):
        script = textwrap.dedent(source)
        monkeypatch.setattr(
            server_svc,
            "_build_java_cmd",
            lambda name, port, java_exe="java": [sys.executable, "-c", script],
        )
        monkeypatch.setattr(java_util, "get_java_executable", lambda: sys.executable)

    yield use_script

    # Never leave a child running if an assertion failed mid-test.
    with server_svc._server_lock:
        entries = list(server_svc._server_processes.values())
    for entry in entries:
        try:
            entry.process.kill()
        except OSError:
            pass


def _run(on_output=None, timeout=20):
    done = threading.Event()
    result = {}

    def on_done(rc):
        result["rc"] = rc
        done.set()

    th = server_svc.start(INSTANCE, on_output=on_output, on_done=on_done)
    assert th is not None
    assert done.wait(timeout), "server worker did not finish: reader likely stalled"
    th.join(timeout)
    return result["rc"]


def test_undecodable_bytes_do_not_kill_reader(fake_server):
    # 0x81/0x8d are undefined in cp1252 and invalid as UTF-8 start bytes: the
    # old locale/strict decoding raised UnicodeDecodeError on this line.
    fake_server(
        r"""
        import sys
        out = sys.stdout.buffer
        out.write(b"\x81\x8d broken\n")
        out.write("café 世界\n".encode("utf-8"))
        out.write(b"after\n")
        out.flush()
        """
    )
    lines = []
    rc = _run(on_output=lines.append)

    assert rc == 0
    assert lines[-3:] == ["�� broken", "café 世界", "after"]


def test_failing_callback_does_not_stop_draining(fake_server):
    # Far more than any OS pipe buffer: if the reader stopped at the first
    # callback error, the child would block on write and never exit.
    fake_server(
        """
        import sys
        for i in range(20000):
            sys.stdout.write("line %d %s\\n" % (i, "x" * 40))
        sys.stdout.write("last\\n")
        """
    )
    seen = []

    def flaky(line):
        if line.startswith("line 0 "):
            raise RuntimeError("event loop is closed")
        seen.append(line)

    rc = _run(on_output=flaky)

    assert rc == 0
    assert seen[-1] == "last"
    assert "line 1 " + "x" * 40 in seen


def test_output_is_drained_without_a_callback(fake_server):
    fake_server(
        """
        import sys
        sys.stdout.write(("y" * 1000 + "\\n") * 2000)
        """
    )
    assert _run(on_output=None) == 0


def test_stdin_commands_reach_the_server_as_utf8(fake_server):
    fake_server(
        r"""
        import sys
        line = sys.stdin.buffer.readline().decode("utf-8").rstrip("\r\n")
        sys.stdout.buffer.write(("got:" + line + "\n").encode("utf-8"))
        sys.stdout.flush()
        """
    )
    lines = []
    got = threading.Event()

    def on_output(line):
        lines.append(line)
        if line.startswith("got:"):
            got.set()

    done = threading.Event()
    th = server_svc.start(INSTANCE, on_output=on_output, on_done=lambda rc: done.set())
    assert th is not None
    # is_instance_running() is already true while starting; wait for the
    # process itself to be registered so send_command can reach its stdin.
    for _ in range(400):
        with server_svc._server_lock:
            if INSTANCE in server_svc._server_processes:
                break
        threading.Event().wait(0.05)
    assert server_svc.send_command("say héllo\n", INSTANCE)
    assert got.wait(20)
    assert done.wait(20)
    assert "got:say héllo" in lines


# -- JVM stdio encoding --------------------------------------------------------


@pytest.fixture
def installed(monkeypatch, tmp_path):
    settings_dir = tmp_path / "appdata" / "HytaleServerManager"
    settings_dir.mkdir(parents=True)
    monkeypatch.setattr(settings, "_SETTINGS_DIR", str(settings_dir))
    monkeypatch.setattr(settings, "_SETTINGS_FILE", str(settings_dir / "settings.json"))
    monkeypatch.setattr(settings, "_cache", None)
    monkeypatch.setattr(settings, "_migrated", False)
    root = tmp_path / "servers"
    server = root / INSTANCE / "Server"
    server.mkdir(parents=True)
    (server / "HytaleServer.jar").write_bytes(b"jar")
    (root / INSTANCE / "Assets.zip").write_bytes(b"zip")
    settings.set_root_dir(str(root))
    return root


def test_java_cmd_asks_for_utf8_stdio_before_jar(installed):
    settings.set_instance_server_settings(INSTANCE, {"ram_max_gb": 4})
    cmd = server_svc._build_java_cmd(INSTANCE, 5520)
    jar = cmd.index("-jar")
    assert "-Dstdout.encoding=UTF-8" in cmd[:jar]
    assert "-Dstderr.encoding=UTF-8" in cmd[:jar]
    assert cmd[0] == "java" and cmd[jar + 1] == "HytaleServer.jar"


def test_java_cmd_sets_utf8_stdio_even_with_server_args(installed):
    # startup_args follow -jar, so they are server arguments and can't
    # change JVM properties; the UTF-8 options must still go before -jar.
    settings.set_instance_server_settings(
        INSTANCE, {"startup_args": ["--bare -Dstdout.encoding=Cp1252"]}
    )
    cmd = server_svc._build_java_cmd(INSTANCE, 5520)
    jar = cmd.index("-jar")
    assert cmd[:jar].count("-Dstdout.encoding=UTF-8") == 1
    assert cmd[:jar].count("-Dstderr.encoding=UTF-8") == 1


def _stub_ports(monkeypatch):
    monkeypatch.setattr(ports, "assign_port_for_instance", lambda name: (5520, 5620))
    monkeypatch.setattr(nitrado, "set_webserver_port_from_game", lambda *a, **k: None)


def test_start_refuses_without_java_and_clears_starting(installed, monkeypatch):
    _stub_ports(monkeypatch)
    monkeypatch.setattr(java_util, "get_java_executable", lambda: None)
    monkeypatch.setattr(
        java_util,
        "get_java_status",
        lambda refresh=False: {"ok": False, "message": "Java 25+ required, found 21 (/x/java)"},
    )

    def no_spawn(*a, **k):
        raise AssertionError("must not launch without Java 25+")

    monkeypatch.setattr(server_svc.subprocess, "Popen", no_spawn)
    out, done = [], []
    assert server_svc.start(INSTANCE, on_output=out.append, on_done=done.append) is None
    assert done == [-1]
    assert any("Java 25+ required, found 21" in line for line in out)
    assert INSTANCE not in server_svc._starting
    # Not stuck: a second attempt is not rejected as "already running".
    out2 = []
    server_svc.start(INSTANCE, on_output=out2.append, on_done=lambda rc: None)
    assert not any("already running" in line for line in out2)


def test_start_launches_resolved_java_path(installed, monkeypatch):
    _stub_ports(monkeypatch)
    java_path = "/opt/jdk-25/bin/java"
    monkeypatch.setattr(java_util, "get_java_executable", lambda: java_path)
    seen = []

    def fake_popen(cmd, **kw):
        seen.append(cmd)
        raise FileNotFoundError(cmd[0])

    monkeypatch.setattr(server_svc.subprocess, "Popen", fake_popen)
    done = threading.Event()
    th = server_svc.start(INSTANCE, on_output=lambda _: None, on_done=lambda rc: done.set())
    assert th is not None
    assert done.wait(20)
    th.join(20)
    assert seen and seen[0][0] == java_path
