import pytest
from starlette.applications import Starlette
from starlette.middleware.cors import CORSMiddleware
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.testclient import TestClient

from auth_middleware import BackendAuthMiddleware, set_expected_token
from cors_origins import DEV_ORIGINS, TAURI_ORIGINS, allowed_origins

TOKEN = "cors-token"


async def ok(_request):
    return JSONResponse({"ok": True})


def _client(origins):
    """Same middleware order as main.create_app: CORS added first, auth outermost."""
    app = Starlette(routes=[Route("/api/settings", ok), Route("/api/health", ok)])
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.add_middleware(BackendAuthMiddleware)
    return TestClient(app)


@pytest.fixture(autouse=True)
def _token():
    set_expected_token(TOKEN)
    yield
    set_expected_token(None)


def _preflight(client, origin):
    return client.options(
        "/api/settings",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "x-backend-token, content-type",
        },
    )


# --- allowed_origins() -----------------------------------------------------------


def test_source_run_allows_tauri_and_vite_dev():
    origins = allowed_origins(environ={}, frozen=False)
    for o in TAURI_ORIGINS + DEV_ORIGINS:
        assert o in origins


def test_frozen_build_allows_only_tauri():
    assert allowed_origins(environ={}, frozen=True) == list(TAURI_ORIGINS)


def test_env_adds_origins_and_strips_slash():
    origins = allowed_origins(
        environ={"HSM_ALLOWED_ORIGINS": " https://panel.example.com/ , http://192.168.1.5:8080,,"},
        frozen=True,
    )
    assert "https://panel.example.com" in origins
    assert "http://192.168.1.5:8080" in origins
    assert "" not in origins


@pytest.mark.parametrize("bad", ["*", "null", "NULL"])
def test_env_refuses_wildcard_and_null(bad):
    origins = allowed_origins(environ={"HSM_ALLOWED_ORIGINS": bad}, frozen=False)
    assert bad not in origins
    assert "*" not in origins


def test_no_duplicate_origins():
    origins = allowed_origins(environ={"HSM_ALLOWED_ORIGINS": "tauri://localhost"}, frozen=True)
    assert origins.count("tauri://localhost") == 1


# --- CORSMiddleware behaviour with these origins ---------------------------------


@pytest.mark.parametrize("origin", TAURI_ORIGINS + DEV_ORIGINS)
def test_preflight_allowed_for_app_origins(origin):
    c = _client(allowed_origins(environ={}, frozen=False))
    r = _preflight(c, origin)
    assert r.status_code == 200
    assert r.headers.get("access-control-allow-origin") == origin
    assert "access-control-allow-credentials" not in r.headers


@pytest.mark.parametrize(
    "origin",
    [
        "http://localhost:3000",
        "http://127.0.0.1:8080",
        "http://localhost",
        "https://evil.example",
        "http://tauri.localhost.evil.example",
        "null",
    ],
)
def test_preflight_refused_for_other_origins(origin):
    c = _client(allowed_origins(environ={}, frozen=False))
    r = _preflight(c, origin)
    assert r.status_code == 400
    assert "access-control-allow-origin" not in r.headers


@pytest.mark.parametrize("origin", DEV_ORIGINS)
def test_vite_dev_origin_refused_in_frozen_build(origin):
    c = _client(allowed_origins(environ={}, frozen=True))
    r = _preflight(c, origin)
    assert r.status_code == 400


def test_env_origin_allowed_in_frozen_build():
    c = _client(
        allowed_origins(environ={"HSM_ALLOWED_ORIGINS": "https://panel.example.com"}, frozen=True)
    )
    r = _preflight(c, "https://panel.example.com")
    assert r.status_code == 200


def test_actual_request_from_app_origin_gets_cors_header():
    c = _client(allowed_origins(environ={}, frozen=True))
    r = c.get(
        "/api/settings",
        headers={"Origin": "http://tauri.localhost", "X-Backend-Token": TOKEN},
    )
    assert r.status_code == 200
    assert r.headers.get("access-control-allow-origin") == "http://tauri.localhost"


def test_actual_request_from_foreign_origin_gets_no_cors_header():
    c = _client(allowed_origins(environ={}, frozen=True))
    r = c.get(
        "/api/settings",
        headers={"Origin": "https://evil.example", "X-Backend-Token": TOKEN},
    )
    assert "access-control-allow-origin" not in r.headers


def test_cors_does_not_bypass_token():
    c = _client(allowed_origins(environ={}, frozen=True))
    r = c.get("/api/settings", headers={"Origin": "tauri://localhost"})
    assert r.status_code == 401
