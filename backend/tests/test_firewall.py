"""Linux firewall detection: never claims a port is blocked without evidence."""

import subprocess

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import api.settings_routes as routes
from services import firewall as fw


def proc(rc=0, out=""):
    return subprocess.CompletedProcess([], rc, stdout=out, stderr="")


def fake_runner(table):
    def run(cmd, **kw):
        r = table.get(tuple(cmd))
        if r is None:
            raise FileNotFoundError(cmd[0])
        return r

    return run


def which_of(*present):
    return lambda name: f"/usr/bin/{name}" if name in present else None


def test_firewalld_active_reports_unknown_ports(tmp_path):
    calls = []

    def runner(cmd, **kw):
        calls.append(cmd)
        return proc(0, "active\n")

    info = fw.linux_firewall_status(
        [(5520, "UDP"), (5620, "TCP")],
        runner=runner,
        which=which_of("firewall-cmd", "systemctl"),
        ufw_conf=str(tmp_path / "none"),
    )
    assert info["firewall"] == "firewalld" and info["active"] is True
    assert info["ports"] == {"5520:UDP": None, "5620:TCP": None}
    # Never asks firewall-cmd (polkit prompt risk); only systemctl is-active.
    assert calls == [["systemctl", "is-active", "firewalld"]]


def test_firewalld_installed_but_inactive(tmp_path):
    runner = fake_runner({("systemctl", "is-active", "firewalld"): proc(3, "inactive\n")})
    info = fw.detect_linux_firewall(
        runner=runner,
        which=which_of("firewall-cmd", "systemctl"),
        ufw_conf=str(tmp_path / "none"),
    )
    assert info == {"firewall": "firewalld", "active": False}


@pytest.mark.parametrize("value, active", [("yes", True), ("no", False), ("YES", True)])
def test_ufw_conf(tmp_path, value, active):
    conf = tmp_path / "ufw.conf"
    conf.write_text(f"# comment\nENABLED={value}\nLOGLEVEL=low\n")
    info = fw.detect_linux_firewall(
        runner=fake_runner({}), which=which_of("ufw"), ufw_conf=str(conf)
    )
    assert (info["firewall"], info["active"]) == ("ufw", active)


def test_ufw_installed_state_unreadable(tmp_path):
    info = fw.detect_linux_firewall(
        runner=fake_runner({}), which=which_of("ufw"), ufw_conf=str(tmp_path / "missing")
    )
    assert (info["firewall"], info["active"]) == ("ufw", None)


def test_no_firewall(tmp_path):
    info = fw.linux_firewall_status(
        [(5520, "UDP")],
        runner=fake_runner({}),
        which=which_of(),
        ufw_conf=str(tmp_path / "x"),
    )
    assert info["firewall"] == "none" and info["active"] is None
    assert info["ports"] == {"5520:UDP": None}


def test_runner_errors_are_unknown_not_crash(tmp_path):
    def boom(cmd, **kw):
        raise subprocess.TimeoutExpired(cmd, 5)

    info = fw.detect_linux_firewall(
        runner=boom, which=which_of("firewall-cmd"), ufw_conf=str(tmp_path / "x")
    )
    assert (
        info["active"] is False and info["firewall"] == "firewalld"
    )  # installed, state unreadable


def client():
    app = FastAPI()
    app.include_router(routes.router, prefix="/api")
    return TestClient(app)


def test_status_route_on_linux_never_false(monkeypatch):
    monkeypatch.setattr(routes.sys, "platform", "linux")
    monkeypatch.setattr(
        fw,
        "detect_linux_firewall",
        lambda **kw: {"firewall": "ufw", "active": True},
    )
    r = client().get("/api/firewall-status", params={"ports": "5520:UDP,5620:TCP"})
    assert r.json() == {"5520:UDP": None, "5620:TCP": None}


def test_info_route_on_linux(monkeypatch):
    monkeypatch.setattr(routes.sys, "platform", "linux")
    monkeypatch.setattr(
        fw,
        "detect_linux_firewall",
        lambda **kw: {"firewall": "firewalld", "active": True},
    )
    body = client().get("/api/firewall-info", params={"ports": "5520:UDP,junk"}).json()
    assert body == {
        "platform": "linux",
        "firewall": "firewalld",
        "active": True,
        "ports": {"5520:UDP": None},
    }


def test_info_route_other_platform(monkeypatch):
    monkeypatch.setattr(routes.sys, "platform", "darwin")
    body = client().get("/api/firewall-info", params={"ports": "5520:UDP"}).json()
    assert body["firewall"] == "none" and body["ports"] == {"5520:UDP": None}
