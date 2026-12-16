import sys

import pytest
from starlette.applications import Starlette
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import Route, WebSocketRoute
from starlette.testclient import TestClient
from starlette.websockets import WebSocket, WebSocketDisconnect

from auth_middleware import (
    SSE_QUERY_TOKEN_PATHS,
    BackendAuthMiddleware,
    dev_no_auth_allowed,
    query_token_allowed,
    resolve_startup_token,
    set_expected_token,
)

TOKEN = "test-token"


async def ok(_request):
    return JSONResponse({"ok": True})


async def sse(_request):
    async def gen():
        yield "event: status\ndata: {}\n\n"
        yield "event: done\ndata: {}\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream")


async def ws_endpoint(websocket: WebSocket):
    await websocket.accept()
    await websocket.send_text("hello")
    await websocket.close()


def _build_app():
    routes = [
        Route("/api/health", ok),
        Route("/api/settings", ok, methods=["GET", "POST"]),
        Route("/api/server/consolex", ok),
        Route("/api/server/console/extra", ok),
        WebSocketRoute("/ws", ws_endpoint),
    ]
    for path in SSE_QUERY_TOKEN_PATHS:
        routes.append(Route(path, sse, methods=["GET", "POST"]))
    app = Starlette(routes=routes)
    app.add_middleware(BackendAuthMiddleware)
    return app


@pytest.fixture
def client():
    set_expected_token(TOKEN)
    yield TestClient(_build_app())
    set_expected_token(None)


def test_health_without_token(client):
    r = client.get("/api/health")
    assert r.status_code == 200


def test_protected_without_token_returns_401(client):
    r = client.get("/api/settings")
    assert r.status_code == 401


def test_protected_with_valid_header(client):
    r = client.get("/api/settings", headers={"X-Backend-Token": TOKEN})
    assert r.status_code == 200


def test_protected_with_wrong_header_returns_401(client):
    r = client.get("/api/settings", headers={"X-Backend-Token": "nope"})
    assert r.status_code == 401


def test_post_with_valid_header(client):
    r = client.post("/api/settings", headers={"X-Backend-Token": TOKEN})
    assert r.status_code == 200


def test_non_ascii_token_header_is_401_not_500(client):
    r = client.get("/api/settings", headers={"X-Backend-Token": b"\xff\xfe"})
    assert r.status_code == 401


# --- ?token= is accepted only on the EventSource SSE routes -------------------


def test_query_token_rejected_on_ordinary_get(client):
    r = client.get("/api/settings", params={"token": TOKEN})
    assert r.status_code == 401


@pytest.mark.parametrize("path", sorted(SSE_QUERY_TOKEN_PATHS))
def test_query_token_accepted_on_sse_get(client, path):
    r = client.get(path, params={"token": TOKEN, "instance": "x"})
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/event-stream")
    assert "event: done" in r.text


@pytest.mark.parametrize("path", sorted(SSE_QUERY_TOKEN_PATHS))
def test_wrong_query_token_rejected_on_sse_get(client, path):
    r = client.get(path, params={"token": "nope"})
    assert r.status_code == 401


@pytest.mark.parametrize("path", sorted(SSE_QUERY_TOKEN_PATHS))
def test_query_token_rejected_on_sse_path_with_post(client, path):
    r = client.post(path, params={"token": TOKEN})
    assert r.status_code == 401


@pytest.mark.parametrize("path", ["/api/server/consolex", "/api/server/console/extra"])
def test_query_token_needs_exact_sse_path(client, path):
    r = client.get(path, params={"token": TOKEN})
    assert r.status_code == 401


def test_header_still_works_on_sse_path(client):
    r = client.get("/api/server/console", headers={"X-Backend-Token": TOKEN})
    assert r.status_code == 200


def test_query_token_allowed_helper():
    assert query_token_allowed("GET", "/api/server/console")
    assert not query_token_allowed("POST", "/api/server/console")
    assert not query_token_allowed("HEAD", "/api/server/console")
    assert not query_token_allowed("GET", "/api/settings")


# --- CORS preflight and other methods -------------------------------------------


def test_cors_preflight_passes_without_token(client):
    r = client.options(
        "/api/settings",
        headers={"Origin": "tauri://localhost", "Access-Control-Request-Method": "GET"},
    )
    # No CORSMiddleware in this app, so the route answers 405 - but not 401.
    assert r.status_code != 401


def test_plain_options_needs_token(client):
    r = client.options("/api/settings")
    assert r.status_code == 401


# --- WebSocket ------------------------------------------------------------------------


def test_websocket_without_token_is_closed(client):
    with pytest.raises(WebSocketDisconnect) as exc:
        with client.websocket_connect("/ws") as ws:
            ws.receive_text()
    assert exc.value.code == 1008


def test_websocket_with_query_token_connects(client):
    with client.websocket_connect(f"/ws?token={TOKEN}") as ws:
        assert ws.receive_text() == "hello"


# --- No token configured: fail closed unless HSM_DEV_NO_AUTH=1 (source only) -------


@pytest.fixture
def no_token(monkeypatch):
    monkeypatch.delenv("HYTALE_BACKEND_TOKEN", raising=False)
    monkeypatch.delenv("HSM_DEV_NO_AUTH", raising=False)
    monkeypatch.delattr(sys, "frozen", raising=False)
    set_expected_token(None)
    yield monkeypatch
    set_expected_token(None)


def test_no_token_without_dev_flag_returns_503(no_token):
    c = TestClient(_build_app())
    assert c.get("/api/settings").status_code == 503
    assert c.get("/api/server/console").status_code == 503
    # Health stays reachable so the app can tell "up but misconfigured" apart.
    assert c.get("/api/health").status_code == 200


def test_no_token_without_dev_flag_closes_websocket(no_token):
    c = TestClient(_build_app())
    with pytest.raises(WebSocketDisconnect):
        with c.websocket_connect("/ws") as ws:
            ws.receive_text()


def test_no_token_with_dev_flag_allows_requests(no_token):
    no_token.setenv("HSM_DEV_NO_AUTH", "1")
    c = TestClient(_build_app())
    assert c.get("/api/settings").status_code == 200


@pytest.mark.parametrize("value", ["", "0", "true", "yes", " 2 "])
def test_dev_flag_must_be_exactly_1(no_token, value):
    no_token.setenv("HSM_DEV_NO_AUTH", value)
    c = TestClient(_build_app())
    assert c.get("/api/settings").status_code == 503


def test_dev_flag_ignored_in_frozen_build(no_token):
    no_token.setenv("HSM_DEV_NO_AUTH", "1")
    no_token.setattr(sys, "frozen", True, raising=False)
    c = TestClient(_build_app())
    assert c.get("/api/settings").status_code == 503


def test_dev_flag_does_not_bypass_a_configured_token(no_token):
    no_token.setenv("HSM_DEV_NO_AUTH", "1")
    set_expected_token(TOKEN)
    c = TestClient(_build_app())
    assert c.get("/api/settings").status_code == 401
    assert c.get("/api/settings", headers={"X-Backend-Token": TOKEN}).status_code == 200


# --- Startup token resolution (main() uses this) ----------------------------------


def test_startup_prefers_cli_token():
    assert (
        resolve_startup_token(" cli ", environ={"HYTALE_BACKEND_TOKEN": "env"}, frozen=False)
        == "cli"
    )


def test_startup_uses_env_token():
    assert (
        resolve_startup_token(None, environ={"HYTALE_BACKEND_TOKEN": " env "}, frozen=True) == "env"
    )


def test_startup_without_token_refuses_to_start():
    with pytest.raises(SystemExit) as exc:
        resolve_startup_token(None, environ={}, frozen=False)
    assert exc.value.code == 2


def test_startup_blank_token_counts_as_missing():
    with pytest.raises(SystemExit):
        resolve_startup_token("  ", environ={"HYTALE_BACKEND_TOKEN": "   "}, frozen=False)


def test_startup_dev_flag_allows_no_token_from_source():
    assert resolve_startup_token(None, environ={"HSM_DEV_NO_AUTH": "1"}, frozen=False) is None


def test_startup_dev_flag_refused_in_frozen_build():
    with pytest.raises(SystemExit):
        resolve_startup_token(None, environ={"HSM_DEV_NO_AUTH": "1"}, frozen=True)


def test_dev_no_auth_allowed_helper():
    assert dev_no_auth_allowed({"HSM_DEV_NO_AUTH": "1"}, frozen=False)
    assert not dev_no_auth_allowed({"HSM_DEV_NO_AUTH": "1"}, frozen=True)
    assert not dev_no_auth_allowed({}, frozen=False)


# --- The allowlist matches the real EventSource routes ---------------------------


def test_sse_query_token_paths_are_real_get_routes():
    """Every allowlisted path must be a GET route on the real routers (same prefixes as
    main.create_app), so a renamed route can't silently keep or lose ?token= access."""
    from fastapi.routing import APIRoute

    from api.mods import router as mods_router
    from api.server import router as server_router
    from api.updater import router as updater_router

    get_routes = set()
    for prefix, router in (
        ("/api/server", server_router),
        ("/api/mods", mods_router),
        ("/api/updater", updater_router),
    ):
        for r in router.routes:
            if isinstance(r, APIRoute) and "GET" in r.methods:
                get_routes.add(prefix + r.path)
    missing = SSE_QUERY_TOKEN_PATHS - get_routes
    assert not missing, f"allowlisted SSE paths without a GET route: {missing}"
