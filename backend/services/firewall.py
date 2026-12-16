"""
Best-effort Linux firewall detection that needs no root and shows no prompts.

The app never changes firewall rules on Linux; it only shows commands. What we
can learn safely:

  - firewalld: `systemctl is-active firewalld` (no authentication). We
    deliberately do not call firewall-cmd: on some polkit policies (RHEL/Rocky
    server) it can pop up a password prompt, and without --zone it only reads
    the default zone, so "listed ports" would give false answers.
  - ufw: /etc/ufw/ufw.conf (world-readable) says whether it is enabled. The
    rule list needs root.
  - neither: no managed firewall found (nftables/iptables rules may exist).

Per-port state is always unknown (None); this module never says a port is open
or blocked, because it can't tell.
"""

import os
import shutil
import subprocess
from collections.abc import Callable
from typing import Optional

from utils.process import child_env

UFW_CONF = "/etc/ufw/ufw.conf"

Runner = Callable[..., "subprocess.CompletedProcess[str]"]


def _run(cmd: list[str], runner: Runner) -> Optional["subprocess.CompletedProcess[str]"]:
    try:
        return runner(
            cmd,
            capture_output=True,
            text=True,
            timeout=5,
            env=child_env(),
        )
    except (OSError, subprocess.SubprocessError):
        return None


def _ufw_enabled(conf_path: str) -> Optional[bool]:
    try:
        with open(conf_path, encoding="utf-8", errors="replace") as f:
            for line in f:
                key, _, value = line.strip().partition("=")
                if key.strip().upper() == "ENABLED":
                    return value.strip().strip('"').lower() in ("yes", "true", "1")
    except OSError:
        return None
    return None


def detect_linux_firewall(
    *,
    runner: Runner = subprocess.run,
    which: Callable[[str], Optional[str]] = shutil.which,
    ufw_conf: str = UFW_CONF,
) -> dict:
    """Return ``{"firewall": "firewalld"|"ufw"|"none", "active": bool|None}``."""
    firewalld_installed = bool(which("firewall-cmd"))
    if firewalld_installed or which("systemctl"):
        state = _run(["systemctl", "is-active", "firewalld"], runner)
        if state is not None and (state.stdout or "").strip() == "active":
            return {"firewall": "firewalld", "active": True}

    ufw_installed = bool(which("ufw")) or os.path.isfile(ufw_conf)
    if ufw_installed:
        enabled = _ufw_enabled(ufw_conf)
        if enabled:
            return {"firewall": "ufw", "active": True}
        if enabled is False:
            return {"firewall": "ufw", "active": False}

    if firewalld_installed:
        return {"firewall": "firewalld", "active": False}
    if ufw_installed:
        return {"firewall": "ufw", "active": None}
    return {"firewall": "none", "active": None}


def linux_firewall_status(port_protocols: list[tuple[int, str]], **kwargs) -> dict:
    """Detection for the UI. ``ports`` maps ``"5520:UDP"`` to None (unknown)."""
    info = detect_linux_firewall(**kwargs)
    ports = {f"{port}:{proto}": None for port, proto in port_protocols}
    return {
        "platform": "linux",
        "firewall": info["firewall"],
        "active": info["active"],
        "ports": ports,
    }
