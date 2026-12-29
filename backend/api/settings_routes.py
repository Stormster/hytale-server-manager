"""
Settings API routes – read/write persistent app settings.
"""

import os
import re
import subprocess
import sys
from typing import Any, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from services import settings
from utils.cloud_sync import detect_cloud_sync
from utils.process import child_env
from utils.secret_redaction import sanitize_settings_for_api

router = APIRouter()


def _get_firewall_rules_for_ports(
    port_protocols: list[tuple[int, str]],
) -> dict[str, Optional[bool]]:
    """Check which (port, protocol) pairs have an inbound Allow rule.

    Returns { "port:protocol": bool } on Windows. Elsewhere the firewall can't be read
    without root, so values are always None
    (unknown). Never False off Windows: "Blocked" needs evidence.
    """
    if sys.platform != "win32":
        if sys.platform.startswith("linux"):
            from services.firewall import linux_firewall_status

            return linux_firewall_status(port_protocols)["ports"]
        return {f"{port}:{protocol}": None for port, protocol in port_protocols}

    result: dict[str, Optional[bool]] = {}
    for port, protocol in port_protocols:
        result[f"{port}:{protocol}"] = False

    try:
        proc = subprocess.run(
            ["netsh", "advfirewall", "firewall", "show", "rule", "name=all"],
            capture_output=True,
            text=True,
            timeout=30,
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
            env=child_env(),
        )
        if proc.returncode != 0:
            return result
        output = proc.stdout or ""
    except Exception:
        return result

    # Parse rule blocks: each has Rule Name, LocalPort, Protocol, Direction, Action
    blocks = re.split(r"\n(?=Rule Name:)", output)
    port_proto_allowed: set[tuple[int, str]] = set()
    for block in blocks:
        if "Rule Name:" not in block:
            continue
        direction = _extract(block, "Direction")
        action = _extract(block, "Action")
        if direction != "In" or action != "Allow":
            continue
        proto = _extract(block, "Protocol")
        local_port = _extract(block, "LocalPort")
        # Skip rules with LocalPort=Any: they are application-based (e.g. Hytale Client/JRE)
        # and only allow that specific executable, not our server's ports globally.
        if local_port == "Any":
            continue
        try:
            port_num = int(local_port)
        except ValueError:
            continue
        for port, protocol in port_protocols:
            if port == port_num and proto in ("Any", protocol.upper()):
                port_proto_allowed.add((port, protocol))

    for port, protocol in port_protocols:
        result[f"{port}:{protocol}"] = (port, protocol) in port_proto_allowed
    return result


def _extract(block: str, key: str) -> str:
    m = re.search(rf"^\s*{re.escape(key)}:\s*(.+)$", block, re.MULTILINE)
    return m.group(1).strip() if m else ""


def get_default_root_dir() -> str:
    """Return the suggested servers root folder: Hytale Servers in the home folder.

    Not under Documents: Windows often moves that into OneDrive, and syncing live
    server worlds corrupts them. Only used for new setups; an existing root_dir is never moved.
    """
    base = os.environ.get("USERPROFILE", os.path.expanduser("~"))
    return os.path.join(base, "Hytale Servers")


class UpdateSettingsRequest(BaseModel):
    root_dir: Optional[str] = None
    experimental_addon_license_key: Optional[str] = None
    experimental_addon_feature_flags: Optional[dict[str, bool]] = None
    instance_name: Optional[str] = None
    instance_server_settings: Optional[dict[str, Any]] = None
    game_port: Optional[int] = None
    webserver_port: Optional[int] = None
    # Background & startup flags (services/settings.py APP_FLAG_DEFAULTS).
    close_to_tray: Optional[bool] = None
    desktop_notifications: Optional[bool] = None
    tray_hint_shown: Optional[bool] = None


@router.get("/port-check")
def port_check(port: int, exclude_instance: Optional[str] = None):
    """Check if a port is in use (by another instance or system). Returns { in_use, conflict_with? }."""
    try:
        from services import server as server_svc
        from services import settings
    except ImportError:
        return {"in_use": False}
    # 1) Check other instances' stored ports (game + webserver)
    ports = settings.get_instance_ports()
    for name, p in ports.items():
        if name == exclude_instance:
            continue
        if isinstance(p, dict):
            g = p.get("game")
            w = p.get("webserver")
            if isinstance(g, int) and g == port:
                return {"in_use": True, "conflict_with": f"Instance '{name}' (game)"}
            if isinstance(w, int) and w == port:
                return {"in_use": True, "conflict_with": f"Instance '{name}' (web)"}
    # 2) Check running servers
    for name, p in server_svc.get_all_running_ports().items():
        if name != exclude_instance and p == port:
            return {"in_use": True, "conflict_with": f"Running instance '{name}'"}
    # 3) Check if system has something bound to this port
    import socket

    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("0.0.0.0", port))
    except OSError:
        return {"in_use": True, "conflict_with": "Another application"}
    return {"in_use": False}


def _parse_port_protocols(ports: str) -> list[tuple[int, str]]:
    port_protocols: list[tuple[int, str]] = []
    for part in ports.split(","):
        part = part.strip()
        if ":" in part:
            p, proto = part.split(":", 1)
            try:
                port_protocols.append((int(p.strip()), proto.strip().upper()))
            except ValueError:
                pass
    return port_protocols


@router.get("/firewall-status")
def firewall_status(ports: str):
    """
    Check which ports have Windows Firewall inbound Allow rules (Windows), or
    Linux detection only (ports are always null = unknown, never false).
    ports: comma-separated "port:protocol" e.g. "5520:UDP,5620:TCP"
    Returns { "5520:UDP": true, "5620:TCP": false, ... }
    """
    port_protocols = _parse_port_protocols(ports)
    if not port_protocols:
        return {}
    return _get_firewall_rules_for_ports(port_protocols)


@router.get("/firewall-info")
def firewall_info(ports: str = ""):
    """
    Which firewall manages this machine, without root. Linux only; Windows has
    /firewall-status. Returns { platform, firewall: "ufw"|"firewalld"|"none"|"windows",
    active: bool|null, ports: { "5520:UDP": true|null } }. null means unknown, not blocked.
    """
    port_protocols = _parse_port_protocols(ports)
    if sys.platform == "win32":
        return {"platform": "win32", "firewall": "windows", "active": None, "ports": {}}
    if sys.platform.startswith("linux"):
        from services.firewall import linux_firewall_status

        return linux_firewall_status(port_protocols)
    return {
        "platform": sys.platform,
        "firewall": "none",
        "active": None,
        "ports": {f"{p}:{proto}": None for p, proto in port_protocols},
    }


class FirewallRule(BaseModel):
    name: str
    port: int
    protocol: str = "UDP"


class AddFirewallRulesRequest(BaseModel):
    rules: list[FirewallRule]


@router.post("/firewall/add-rules")
def add_firewall_rules(body: AddFirewallRulesRequest):
    """
    Attempt to add Windows Firewall inbound allow rules. Requires admin privileges.
    Returns { "ok": bool, "added": int, "message": str }.
    """
    if sys.platform != "win32":
        return {"ok": False, "added": 0, "message": "Windows only"}
    added = 0
    for r in body.rules:
        name = r.name
        port = r.port
        protocol = r.protocol.upper()
        if not name or port is None or protocol not in ("TCP", "UDP"):
            continue
        try:
            proc = subprocess.run(
                [
                    "netsh",
                    "advfirewall",
                    "firewall",
                    "add",
                    "rule",
                    f"name={name}",
                    "dir=in",
                    "action=allow",
                    f"protocol={protocol}",
                    f"localport={port}",
                ],
                capture_output=True,
                text=True,
                timeout=10,
                creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
                env=child_env(),
            )
            if proc.returncode == 0:
                added += 1
        except Exception:
            pass
    return {
        "ok": added > 0,
        "added": added,
        "message": f"Added {added} rule(s)" if added else "Failed (try running as Administrator)",
    }


@router.get("/settings")
def get_settings():
    from services import instances as inst_svc

    data = settings.get_all()
    # When running with tauri:dev:addons, expose dev license key from env so UI shows as validated (key never in repo)
    from plugin_loader import dev_addon_env_value

    if dev_addon_env_value():  # None in a built app
        data["experimental_addon_license_key"] = (
            os.environ.get("HSM_DEV_LICENSE_KEY") or ""
        ).strip()
    data["default_root_dir"] = get_default_root_dir()
    data["root_dir_cloud_sync"] = detect_cloud_sync(data.get("root_dir", ""))
    data["onboarding_completed"] = settings.has_completed_onboarding()
    # Effective values, so the UI never repeats the defaults.
    data.update(settings.get_app_flags())

    # Clear stale active_instance if it no longer exists (e.g. fresh install with leftover settings)
    active = data.get("active_instance")
    if active:
        instance_names = [i["name"] for i in inst_svc.list_instances()]
        if active not in instance_names:
            settings.set_active_instance("")
            data["active_instance"] = ""

    return sanitize_settings_for_api(data)


@router.get("/settings/check-root")
def check_root(path: str):
    """Check a folder before it is saved as the servers root. Returns { cloud_sync }:
    the sync provider's name when the folder is inside a synced folder, else null."""
    if not path.strip():
        return {"cloud_sync": None}
    if "\x00" in path:
        raise HTTPException(status_code=400, detail="Invalid path")
    try:
        return {"cloud_sync": detect_cloud_sync(os.path.abspath(path))}
    except (ValueError, OSError):
        raise HTTPException(status_code=400, detail="Invalid path")


def _whole_seconds(raw: Any) -> Optional[int]:
    """A whole number of seconds from an int, an integral float or a numeric string, else None."""
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw
    if isinstance(raw, float):
        return int(raw) if raw.is_integer() else None
    if isinstance(raw, str) and re.fullmatch(r"[ \t]*[0-9]{1,6}[ \t]*", raw):
        return int(raw)
    return None


def _check_stop_timeout(values: dict[str, Any]) -> None:
    """400 unless the save window is a whole number of seconds in range (null or "" resets to the default)."""
    if "stop_timeout_seconds" not in values:
        return
    raw = values["stop_timeout_seconds"]
    if raw is None or raw == "":
        return
    low, high = settings.STOP_TIMEOUT_MIN_SECONDS, settings.STOP_TIMEOUT_MAX_SECONDS
    seconds = _whole_seconds(raw)
    if seconds is None or not low <= seconds <= high:
        raise HTTPException(
            status_code=400,
            detail=f"stop_timeout_seconds must be a whole number from {low:g} to {high:g}.",
        )


@router.put("/settings")
def update_settings(body: UpdateSettingsRequest):
    # Validate first so a rejected request changes nothing.
    if body.instance_server_settings is not None:
        _check_stop_timeout(body.instance_server_settings)
    if body.root_dir is not None:
        path = os.path.abspath(body.root_dir)
        os.makedirs(path, exist_ok=True)
        settings.set_root_dir(path)
    if body.experimental_addon_license_key is not None:
        from api.info import invalidate_experimental_addon_update_cache

        settings.set_experimental_addon_license_key(body.experimental_addon_license_key)
        invalidate_experimental_addon_update_cache()
    if body.experimental_addon_feature_flags is not None:
        settings.set_experimental_addon_feature_flags(body.experimental_addon_feature_flags)
    app_flags = {
        key: value
        for key, value in (
            ("close_to_tray", body.close_to_tray),
            ("desktop_notifications", body.desktop_notifications),
            ("tray_hint_shown", body.tray_hint_shown),
        )
        if value is not None
    }
    if app_flags:
        settings.set_app_flags(app_flags)
    if body.instance_name and body.instance_server_settings is not None:
        settings.set_instance_server_settings(body.instance_name, body.instance_server_settings)
    if body.instance_name:
        game = (
            body.game_port if body.game_port is not None and 1 <= body.game_port <= 65535 else None
        )
        webserver = (
            body.webserver_port
            if body.webserver_port is not None and 1 <= body.webserver_port <= 65535
            else None
        )
        if game is not None or webserver is not None:
            cur_g, cur_w = settings.get_instance_port(body.instance_name)
            game = game if game is not None else cur_g or 5520
            webserver = (
                webserver if webserver is not None else (cur_w if cur_w is not None else game + 100)
            )
            settings.set_instance_port(body.instance_name, game, webserver)
            root = settings.get_root_dir()
            if root and webserver is not None:
                server_dir = os.path.join(root, body.instance_name, "Server")
                if os.path.isdir(server_dir):
                    from services.nitrado_plugins import set_webserver_port

                    set_webserver_port(server_dir, webserver)
    data = settings.get_all()
    data.update(settings.get_app_flags())
    data["root_dir_cloud_sync"] = detect_cloud_sync(data.get("root_dir", ""))
    return sanitize_settings_for_api(data)
