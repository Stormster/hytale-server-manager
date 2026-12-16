"""
Best-effort Linux firewall detection that needs no root.

The app never changes firewall rules on Linux; it only shows commands. What we
can learn without privileges:

  - ufw: /etc/ufw/ufw.conf (world-readable) says whether it is enabled. The
    rule list needs root, so per-port state stays unknown.
  - firewalld: `firewall-cmd --state` and `--list-ports` work for a normal user
    on most desktops. A port that is listed is allowed. An unlisted port is NOT
    reported as blocked, because services, rich rules or the zone policy may
    still allow it.
  - neither: no managed firewall found (nftables/iptables rules may exist).

Per-port values are therefore True (evidence it is allowed) or None (unknown).
Nothing here returns False for Linux.
"""

import os
import shutil
import subprocess
from typing import Callable, Optional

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
        with open(conf_path, "r", encoding="utf-8", errors="replace") as f:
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
    """Return ``{"firewall": "firewalld"|"ufw"|"none", "active": bool|None,
    "open_ports": set[str]}``. ``open_ports`` holds ``"5520/udp"`` entries that
    are listed as open (firewalld only)."""
    if which("firewall-cmd"):
        state = _run(["firewall-cmd", "--state"], runner)
        if state is not None and state.returncode == 0 and "running" in (state.stdout or "").lower() \
                and "not running" not in (state.stdout or "").lower():
            open_ports: set[str] = set()
            listed = _run(["firewall-cmd", "--list-ports"], runner)
            if listed is not None and listed.returncode == 0:
                open_ports = {p.strip().lower() for p in (listed.stdout or "").split() if p.strip()}
            return {"firewall": "firewalld", "active": True, "open_ports": open_ports}

    ufw_installed = bool(which("ufw")) or os.path.isfile(ufw_conf)
    if ufw_installed:
        enabled = _ufw_enabled(ufw_conf)
        if enabled:
            return {"firewall": "ufw", "active": True, "open_ports": set()}
        if enabled is False:
            return {"firewall": "ufw", "active": False, "open_ports": set()}

    if which("firewall-cmd"):
        # Installed but not running (state check failed or said "not running").
        return {"firewall": "firewalld", "active": False, "open_ports": set()}
    if ufw_installed:
        return {"firewall": "ufw", "active": None, "open_ports": set()}
    return {"firewall": "none", "active": None, "open_ports": set()}


def linux_firewall_status(port_protocols: list[tuple[int, str]], **kwargs) -> dict:
    """Detection plus per-port evidence for the UI.

    ``ports`` maps ``"5520:UDP"`` to True (listed as open) or None (unknown).
    """
    info = detect_linux_firewall(**kwargs)
    ports = {
        f"{port}:{proto}": (True if f"{port}/{proto.lower()}" in info["open_ports"] else None)
        for port, proto in port_protocols
    }
    return {"platform": "linux", "firewall": info["firewall"], "active": info["active"], "ports": ports}
