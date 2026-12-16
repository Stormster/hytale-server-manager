"""
Request authentication for the backend API.

The token comes from HYTALE_BACKEND_TOKEN (set by Tauri) or --auth-token.
Every request must send it in the X-Backend-Token header, with two exceptions:

- GET /api/health needs no token.
- GET requests to the SSE stream routes in SSE_QUERY_TOKEN_PATHS may send it as
  ?token= instead, because EventSource cannot set request headers. Everywhere else a
  query token is ignored, so the token does not end up in ordinary URLs.

When no token is configured the backend fails closed: main() refuses to start and
this middleware answers 503 to everything but /api/health. The one way to run without
auth is HSM_DEV_NO_AUTH=1, and only from source (never in a frozen, shipped build),
e.g. `npm run dev:vite` in a browser against `python main.py`. `npm run dev` does not
need it: Tauri passes a token in dev too.

This is a pure ASGI middleware (not BaseHTTPMiddleware) so streaming responses (SSE)
pass straight through without being wrapped.
"""

from __future__ import annotations

import os
import secrets
import sys

from starlette.datastructures import Headers, QueryParams
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send
from starlette.websockets import WebSocketClose

TOKEN_HEADER = "x-backend-token"
HEALTH_PATH = "/api/health"

# GET routes that return text/event-stream and are opened with EventSource
# (subscribeSSE in src/api/client.ts). Only these accept ?token=.
# SSE routes reached with POST (auth refresh, fetch-downloader, update, update-all)
# use fetch() and send the header, so they are not listed.
SSE_QUERY_TOKEN_PATHS = frozenset(
    {
        "/api/server/console",
        "/api/server/events",
        "/api/mods/watch",
        "/api/updater/setup",
    }
)

TOKEN_ENV = "HYTALE_BACKEND_TOKEN"
DEV_NO_AUTH_ENV = "HSM_DEV_NO_AUTH"

_EXPECTED_TOKEN: str | None = None


def get_expected_token() -> str | None:
    """Token that must be sent by the frontend. None = no token configured."""
    global _EXPECTED_TOKEN
    if _EXPECTED_TOKEN is None:
        _EXPECTED_TOKEN = (os.environ.get(TOKEN_ENV) or "").strip() or None
    return _EXPECTED_TOKEN


def set_expected_token(token: str | None) -> None:
    """Set token (e.g. from CLI --auth-token). Used by main()."""
    global _EXPECTED_TOKEN
    _EXPECTED_TOKEN = token


def dev_no_auth_allowed(environ=None, frozen: bool | None = None) -> bool:
    """True only when HSM_DEV_NO_AUTH=1 is set and we run from source, not a shipped build."""
    environ = os.environ if environ is None else environ
    frozen = getattr(sys, "frozen", False) if frozen is None else frozen
    if frozen:
        return False
    return (environ.get(DEV_NO_AUTH_ENV) or "").strip() == "1"


def resolve_startup_token(
    cli_token: str | None, environ=None, frozen: bool | None = None
) -> str | None:
    """Pick the auth token at startup (--auth-token, then HYTALE_BACKEND_TOKEN).

    Returns the token, or None when running without auth is explicitly allowed
    (dev_no_auth_allowed). Raises SystemExit(2) when there is neither, so a backend
    started without a token never serves the API open.
    """
    environ = os.environ if environ is None else environ
    token = (cli_token or environ.get(TOKEN_ENV) or "").strip() or None
    if token:
        return token
    if dev_no_auth_allowed(environ, frozen):
        print(
            f"[Backend] WARNING: {DEV_NO_AUTH_ENV}=1 and no auth token - the API on "
            "127.0.0.1 accepts requests from ANY local process. Development only.",
            file=sys.stderr,
            flush=True,
        )
        return None
    print(
        f"[Backend] ERROR: no auth token configured. Set {TOKEN_ENV} (or --auth-token). "
        f"For local development from source without auth, set {DEV_NO_AUTH_ENV}=1.",
        file=sys.stderr,
        flush=True,
    )
    raise SystemExit(2)


def query_token_allowed(method: str, path: str) -> bool:
    """True when a request may authenticate with ?token= (EventSource SSE routes only)."""
    return method == "GET" and path in SSE_QUERY_TOKEN_PATHS


def _tokens_match(given: str | None, expected: str) -> bool:
    # Compare bytes: compare_digest raises TypeError on non-ASCII str.
    return secrets.compare_digest((given or "").encode("utf-8"), expected.encode("utf-8"))


class BackendAuthMiddleware:
    """Require the backend token on every HTTP and WebSocket request when one is configured."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        scope_type = scope["type"]
        if scope_type not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        expected = get_expected_token()
        if not expected:
            if dev_no_auth_allowed() or (scope_type == "http" and path == HEALTH_PATH):
                await self.app(scope, receive, send)
                return
            # No token and no explicit dev opt-out: fail closed.
            if scope_type == "websocket":
                await WebSocketClose(code=1011)(scope, receive, send)
                return
            response = JSONResponse(
                status_code=503,
                content={"detail": "Backend auth token is not configured"},
            )
            await response(scope, receive, send)
            return

        headers = Headers(scope=scope)

        if scope_type == "http":
            method = scope.get("method", "GET")
            # CORS preflight carries no custom headers; let CORSMiddleware answer it.
            # The real request that follows still needs the token.
            if method == "OPTIONS" and "access-control-request-method" in headers:
                await self.app(scope, receive, send)
                return
            if path == HEALTH_PATH:
                await self.app(scope, receive, send)
                return
            allow_query = query_token_allowed(method, path)
        else:
            # Browsers cannot set headers on a WebSocket handshake either.
            allow_query = True

        token = headers.get(TOKEN_HEADER)
        if not token and allow_query:
            token = QueryParams(scope.get("query_string", b"")).get("token")

        if _tokens_match(token, expected):
            await self.app(scope, receive, send)
            return

        if scope_type == "websocket":
            await WebSocketClose(code=1008)(scope, receive, send)
            return
        response = JSONResponse(
            status_code=401,
            content={"detail": "Missing or invalid backend token"},
        )
        await response(scope, receive, send)
