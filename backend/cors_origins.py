"""
Origins allowed to call the backend from a browser context (CORS).

The token in X-Backend-Token is the real access control; CORS only keeps other web
pages from reading responses.

- Always: the Tauri 2 webview origins. Windows (WebView2) sends http://tauri.localhost
  (https://tauri.localhost with useHttpsScheme, or after an upgrade from Tauri 1);
  Linux (WebKitGTK) and macOS send tauri://localhost.
- From source only (not a frozen build): the Vite dev server, which is the webview's
  origin under `npm run dev` and the page origin for `npm run dev:vite`.
- HSM_ALLOWED_ORIGINS: extra comma-separated origins, e.g. for a future headless/web
  mode. "*" and "null" are refused.
"""

from __future__ import annotations

import os
import sys

ALLOWED_ORIGINS_ENV = "HSM_ALLOWED_ORIGINS"

TAURI_ORIGINS = (
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
)

# vite.config.ts: port 1420, strictPort, host defaults to localhost.
DEV_ORIGINS = (
    "http://localhost:1420",
    "http://127.0.0.1:1420",
)


def allowed_origins(environ=None, frozen: bool | None = None) -> list[str]:
    environ = os.environ if environ is None else environ
    frozen = getattr(sys, "frozen", False) if frozen is None else frozen

    origins = list(TAURI_ORIGINS)
    if not frozen:
        origins.extend(DEV_ORIGINS)

    for raw in (environ.get(ALLOWED_ORIGINS_ENV) or "").split(","):
        origin = raw.strip().rstrip("/")
        if not origin:
            continue
        if origin == "*" or origin.lower() == "null":
            print(
                f"[Backend] Ignoring {ALLOWED_ORIGINS_ENV} entry {origin!r}: "
                "wildcard and null origins are not allowed.",
                file=sys.stderr,
                flush=True,
            )
            continue
        if origin not in origins:
            origins.append(origin)
    return origins
