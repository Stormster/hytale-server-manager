"""HTTP client for hytalemanager.com API."""

from __future__ import annotations

import os
import sys

import requests
from fastapi import HTTPException

from services import pro_license

_SITE = "https://hytalemanager.com"
SITE_BASE_URL = (
    _SITE
    if getattr(sys, "frozen", False)
    else os.environ.get("HYTALE_MANAGER_SITE_BASE_URL", _SITE).rstrip("/")
)
REQUEST_TIMEOUT = 20


def site_error_to_http(res: requests.Response, key: str | None = None) -> HTTPException:
    try:
        data = res.json()
    except Exception:
        data = {}
    if not isinstance(data, dict):
        data = {}
    # A CDN challenge or proxy outage must not revoke an offline grant.
    if (
        key
        and pro_license.on_rejected
        and (
            (res.status_code == 401 and data.get("error") == "invalid_license")
            or (res.status_code == 403 and data.get("error") == "activation_limit")
        )
    ):
        pro_license.on_rejected(key)
    msg = data.get("error") or data.get("detail") or f"Site request failed (HTTP {res.status_code})"
    code = res.status_code if res.status_code in (400, 401, 403, 429) else 502
    return HTTPException(code, msg)


def request_site_json(
    path: str,
    *,
    params: dict | None = None,
    headers: dict | None = None,
    timeout: int = REQUEST_TIMEOUT,
) -> dict:
    url = f"{SITE_BASE_URL}{path}"
    try:
        res = requests.get(
            url, params=params, headers=headers or {}, timeout=timeout, allow_redirects=False
        )
    except Exception as e:
        raise HTTPException(502, "Failed to contact update service.") from e
    key = (headers or {}).get("x-license-key")
    if res.status_code != 200:
        raise site_error_to_http(res, key)
    try:
        data = res.json()
        if key and data.get("valid") is False and pro_license.on_rejected:
            pro_license.on_rejected(key)
        return data
    except Exception as e:
        raise HTTPException(502, f"Update service returned invalid JSON: {e}") from e
