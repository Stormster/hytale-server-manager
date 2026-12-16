"""
Request authentication for the backend API.

The token comes from HYTALE_BACKEND_TOKEN (set by Tauri) or --auth-token.
Every request must send it in the X-Backend-Token header, with two exceptions:

- GET /api/health needs no token.
- GET requests to the SSE stream routes in SSE_QUERY_TOKEN_PATHS may send it as
  ?token= instead, because EventSource cannot set request headers. Everywhere else a
  query token is ignored, so the token does not end up in ordinary URLs.

When no token is configured, auth is disabled (dev / standalone).

This is a pure ASGI middleware (not BaseHTTPMiddleware) so streaming responses (SSE)
pass straight through without being wrapped.
"""

from __future__ import annotations

import os
import secrets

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
        "/api/mods/watch",
        "/api/updater/setup",
    }
)

_EXPECTED_TOKEN: str | None = None


def get_expected_token() -> str | None:
    """Token that must be sent by the frontend. None = no token configured."""
    global _EXPECTED_TOKEN
    if _EXPECTED_TOKEN is None:
        _EXPECTED_TOKEN = (os.environ.get("HYTALE_BACKEND_TOKEN") or "").strip() or None
    return _EXPECTED_TOKEN


def set_expected_token(token: str | None) -> None:
    """Set token (e.g. from CLI --auth-token). Used by main()."""
    global _EXPECTED_TOKEN
    _EXPECTED_TOKEN = token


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

        expected = get_expected_token()
        if not expected:
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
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
