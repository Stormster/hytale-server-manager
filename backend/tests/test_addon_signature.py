"""Addon signature pinning and the enforcement switch.

Keys are throwaway Ed25519 pairs generated per test run.
"""

import base64
import hashlib

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

import addon_signature
from addon_signature import KEY_PINNED, KEY_SERVER, check_addon_signature, enforcement_enabled

WHEEL = b"PK\x03\x04 fake wheel bytes for tests"
WHEEL_SHA = hashlib.sha256(WHEEL).hexdigest()


def _pub_b64(priv: Ed25519PrivateKey) -> str:
    raw = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    return base64.b64encode(raw).decode()


def _sign(priv: Ed25519PrivateKey, sha_hex: str = WHEEL_SHA, *, hex_payload: bool = False) -> str:
    payload = sha_hex.encode("ascii") if hex_payload else bytes.fromhex(sha_hex)
    return base64.b64encode(priv.sign(payload)).decode()


@pytest.fixture
def release_key():
    return Ed25519PrivateKey.generate()


@pytest.fixture
def other_key():
    return Ed25519PrivateKey.generate()


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    monkeypatch.delenv(addon_signature.ENFORCE_ENV, raising=False)


# --- Pinned key ----------------------------------------------------------------------


@pytest.mark.parametrize("enforce", [False, True])
@pytest.mark.parametrize("hex_payload", [False, True])
def test_pinned_valid_signature_is_verified(release_key, enforce, hex_payload):
    r = check_addon_signature(
        sha256_hex=WHEEL_SHA,
        signature_b64=_sign(release_key, hex_payload=hex_payload),
        pinned_key_b64=_pub_b64(release_key),
        enforce=enforce,
    )
    assert r.verified and r.key_source == KEY_PINNED and r.warning is None


def test_pinned_invalid_signature_enforcement_off_warns_and_allows(release_key, other_key):
    r = check_addon_signature(
        sha256_hex=WHEEL_SHA,
        signature_b64=_sign(other_key),
        pinned_key_b64=_pub_b64(release_key),
        enforce=False,
    )
    assert not r.verified and r.key_source is None
    assert "does not match" in r.warning


def test_pinned_invalid_signature_enforcement_on_refuses(release_key, other_key):
    with pytest.raises(HTTPException) as exc:
        check_addon_signature(
            sha256_hex=WHEEL_SHA,
            signature_b64=_sign(other_key),
            pinned_key_b64=_pub_b64(release_key),
            enforce=True,
        )
    assert exc.value.status_code == 400
    assert "enforcement is on" in exc.value.detail


def test_pinned_signature_over_other_file_is_invalid(release_key):
    other_sha = hashlib.sha256(b"tampered").hexdigest()
    r = check_addon_signature(
        sha256_hex=WHEEL_SHA,
        signature_b64=_sign(release_key, other_sha),
        pinned_key_b64=_pub_b64(release_key),
        enforce=False,
    )
    assert not r.verified


@pytest.mark.parametrize("sig", ["", "   ", None])
def test_pinned_no_signature_enforcement_off_warns_and_allows(release_key, sig):
    r = check_addon_signature(
        sha256_hex=WHEEL_SHA, signature_b64=sig, pinned_key_b64=_pub_b64(release_key), enforce=False
    )
    assert not r.verified
    assert "not signed" in r.warning


def test_pinned_no_signature_enforcement_on_refuses(release_key):
    with pytest.raises(HTTPException) as exc:
        check_addon_signature(
            sha256_hex=WHEEL_SHA,
            signature_b64=None,
            pinned_key_b64=_pub_b64(release_key),
            enforce=True,
        )
    assert exc.value.status_code == 400


def test_pinned_malformed_signature_is_invalid_not_crash(release_key):
    r = check_addon_signature(
        sha256_hex=WHEEL_SHA,
        signature_b64="not base64 !!",
        pinned_key_b64=_pub_b64(release_key),
        enforce=False,
    )
    assert not r.verified


def test_server_key_is_never_trusted_while_a_key_is_pinned(release_key, other_key):
    """An attacker-controlled update response signs with its own key and sends that key."""
    kwargs = dict(
        sha256_hex=WHEEL_SHA,
        signature_b64=_sign(other_key),
        server_public_key_b64=_pub_b64(other_key),
        pinned_key_b64=_pub_b64(release_key),
    )
    r = check_addon_signature(**kwargs, enforce=False)
    assert not r.verified and r.key_source is None
    with pytest.raises(HTTPException):
        check_addon_signature(**kwargs, enforce=True)


def test_pinned_key_verifies_even_if_server_sends_no_key(release_key):
    r = check_addon_signature(
        sha256_hex=WHEEL_SHA,
        signature_b64=_sign(release_key),
        server_public_key_b64=None,
        pinned_key_b64=_pub_b64(release_key),
        enforce=True,
    )
    assert r.verified and r.key_source == KEY_PINNED


def test_invalid_pinned_key_is_a_500(release_key):
    with pytest.raises(HTTPException) as exc:
        check_addon_signature(
            sha256_hex=WHEEL_SHA,
            signature_b64=_sign(release_key),
            pinned_key_b64="AAAA",
            enforce=False,
        )
    assert exc.value.status_code == 500


# --- No pinned key ---------------------------------------------------------------------


def test_no_pin_enforcement_on_refuses_everything(release_key):
    with pytest.raises(HTTPException) as exc:
        check_addon_signature(
            sha256_hex=WHEEL_SHA,
            signature_b64=_sign(release_key),
            server_public_key_b64=_pub_b64(release_key),
            pinned_key_b64=None,
            enforce=True,
        )
    assert exc.value.status_code == 500


def test_no_pin_unsigned_update_proceeds_logged_but_no_ui_warning(capsys):
    r = check_addon_signature(
        sha256_hex=WHEEL_SHA, signature_b64=None, pinned_key_b64=None, enforce=False
    )
    assert not r.verified and r.warning is None
    assert "[addon-signature] WARNING" in capsys.readouterr().err


def test_no_pin_legacy_server_key_verification(release_key):
    r = check_addon_signature(
        sha256_hex=WHEEL_SHA,
        signature_b64=_sign(release_key),
        server_public_key_b64=_pub_b64(release_key),
        pinned_key_b64=None,
        enforce=False,
    )
    assert r.verified and r.key_source == KEY_SERVER and r.warning is None


def test_no_pin_legacy_invalid_signature_still_refused(release_key, other_key):
    """Unchanged from before: a present-but-bad signature was refused, and still is."""
    with pytest.raises(HTTPException) as exc:
        check_addon_signature(
            sha256_hex=WHEEL_SHA,
            signature_b64=_sign(other_key),
            server_public_key_b64=_pub_b64(release_key),
            pinned_key_b64=None,
            enforce=False,
        )
    assert exc.value.status_code == 400


@pytest.mark.parametrize("which", ["sig", "key"])
def test_no_pin_legacy_partial_metadata_still_502(release_key, which):
    with pytest.raises(HTTPException) as exc:
        check_addon_signature(
            sha256_hex=WHEEL_SHA,
            signature_b64=_sign(release_key) if which == "sig" else None,
            server_public_key_b64=_pub_b64(release_key) if which == "key" else None,
            pinned_key_b64=None,
            enforce=False,
        )
    assert exc.value.status_code == 502


@pytest.mark.parametrize("bad", [("@@@", "key"), ("sig", "@@@")])
def test_no_pin_legacy_malformed_metadata_still_502(release_key, bad):
    sig = _sign(release_key) if bad[0] == "sig" else bad[0]
    key = _pub_b64(release_key) if bad[1] == "key" else bad[1]
    with pytest.raises(HTTPException) as exc:
        check_addon_signature(
            sha256_hex=WHEEL_SHA,
            signature_b64=sig,
            server_public_key_b64=key,
            pinned_key_b64=None,
            enforce=False,
        )
    assert exc.value.status_code == 502


def test_no_pin_manual_install_proceeds_logged_but_no_ui_warning(release_key, capsys):
    r = check_addon_signature(
        sha256_hex=WHEEL_SHA,
        signature_b64=_sign(release_key),
        manual=True,
        pinned_key_b64=None,
        enforce=False,
    )
    assert not r.verified and r.warning is None
    assert "no pinned signing key" in capsys.readouterr().err


# --- Enforcement switch and the shipped constants -------------------------------------


def test_enforcement_defaults_off():
    assert addon_signature.ENFORCE_ADDON_SIGNATURE is False
    assert enforcement_enabled({}) is False


def test_enforcement_env_can_only_turn_it_on(monkeypatch):
    assert enforcement_enabled({addon_signature.ENFORCE_ENV: "1"}) is True
    assert enforcement_enabled({addon_signature.ENFORCE_ENV: "0"}) is False
    monkeypatch.setattr(addon_signature, "ENFORCE_ADDON_SIGNATURE", True)
    assert enforcement_enabled({addon_signature.ENFORCE_ENV: "0"}) is True
    assert enforcement_enabled({}) is True


def test_shipped_pinned_key_parses_when_set():
    key = addon_signature.PINNED_ADDON_PUBLIC_KEY_B64
    if key is None:
        pytest.skip("no addon signing key pinned yet")
    addon_signature._load_public_key(key)


def test_enforcement_is_never_shipped_without_a_pinned_key():
    if addon_signature.ENFORCE_ADDON_SIGNATURE:
        assert addon_signature.PINNED_ADDON_PUBLIC_KEY_B64, (
            "ENFORCE_ADDON_SIGNATURE is on but no key is pinned: every addon install would fail"
        )


# --- Routes ---------------------------------------------------------------------------


@pytest.fixture
def addon_app(tmp_path, monkeypatch):
    import api.addon_routes as routes

    monkeypatch.setattr(routes, "get_addons_dir", lambda: tmp_path)
    monkeypatch.setattr(routes, "_invalidate_addon_info_snapshot", lambda: None)
    app = FastAPI()
    app.include_router(routes.router)
    return TestClient(app), tmp_path, routes


def _pin(monkeypatch, priv, enforce=False):
    monkeypatch.setattr(
        addon_signature, "PINNED_ADDON_PUBLIC_KEY_B64", _pub_b64(priv) if priv else None
    )
    monkeypatch.setattr(addon_signature, "ENFORCE_ADDON_SIGNATURE", enforce)


def test_manual_install_unsigned_today_installs_without_ui_warning(addon_app, monkeypatch):
    client, d, _ = addon_app
    _pin(monkeypatch, None)
    r = client.post("/api/addon/install", files={"file": ("experimental_addon.whl", WHEEL)})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] and body["signature_verified"] is False
    assert body["signature_warning"] is None
    assert (d / "experimental_addon.whl").read_bytes() == WHEEL


def test_manual_install_pinned_valid_signature(addon_app, monkeypatch, release_key):
    client, d, _ = addon_app
    _pin(monkeypatch, release_key, enforce=True)
    r = client.post(
        "/api/addon/install",
        files={"file": ("experimental_addon.whl", WHEEL)},
        data={"signature": _sign(release_key)},
    )
    assert r.status_code == 200, r.text
    assert r.json()["signature_verified"] is True
    assert r.json()["signature_key"] == KEY_PINNED
    assert r.json()["signature_warning"] is None


def test_manual_install_enforced_unsigned_is_refused_and_keeps_old_addon(
    addon_app, monkeypatch, release_key
):
    client, d, _ = addon_app
    (d / "experimental_addon.whl").write_bytes(b"old addon")
    _pin(monkeypatch, release_key, enforce=True)
    r = client.post("/api/addon/install", files={"file": ("experimental_addon.whl", WHEEL)})
    assert r.status_code == 400
    assert (d / "experimental_addon.whl").read_bytes() == b"old addon"


def _fake_site(monkeypatch, routes, *, signature=None, public_key=None):
    def fake_request_site_json(path, params=None, headers=None):
        return {
            "update_available": True,
            "latest_version": "9.9.9",
            "download_url": "https://example.invalid/addon.whl",
            "sha256": WHEEL_SHA,
            "signature": signature,
            "public_key": public_key,
            "public_key_id": "test",
        }

    def fake_download(url, target):
        target.write_bytes(WHEEL)
        return WHEEL_SHA

    monkeypatch.setattr(routes, "request_site_json", fake_request_site_json)
    monkeypatch.setattr(routes, "_download_with_sha256", fake_download)


def test_update_install_pinned_valid(addon_app, monkeypatch, release_key):
    client, d, routes = addon_app
    _pin(monkeypatch, release_key, enforce=True)
    _fake_site(monkeypatch, routes, signature=_sign(release_key))
    r = client.post("/api/addon/update/install", json={"license_key": "k"})
    assert r.status_code == 200, r.text
    assert r.json()["signature_verified"] is True and r.json()["signature_key"] == KEY_PINNED
    assert (d / "experimental_addon.whl").read_bytes() == WHEEL


def test_update_install_unsigned_enforcement_off_installs_with_warning(
    addon_app, monkeypatch, release_key
):
    client, d, routes = addon_app
    _pin(monkeypatch, release_key, enforce=False)
    _fake_site(monkeypatch, routes)
    r = client.post("/api/addon/update/install", json={"license_key": "k"})
    assert r.status_code == 200, r.text
    assert r.json()["signature_verified"] is False and r.json()["signature_warning"]
    assert (d / "experimental_addon.whl").read_bytes() == WHEEL


def test_update_install_spoofed_server_key_enforced_is_refused(
    addon_app, monkeypatch, release_key, other_key
):
    client, d, routes = addon_app
    (d / "experimental_addon.whl").write_bytes(b"old addon")
    _pin(monkeypatch, release_key, enforce=True)
    _fake_site(monkeypatch, routes, signature=_sign(other_key), public_key=_pub_b64(other_key))
    r = client.post("/api/addon/update/install", json={"license_key": "k"})
    assert r.status_code == 400
    assert (d / "experimental_addon.whl").read_bytes() == b"old addon"
    # The temp download was cleaned up.
    assert [p.name for p in d.iterdir()] == ["experimental_addon.whl"]


def test_update_install_today_unsigned_still_installs(addon_app, monkeypatch):
    """Current shipped config (no pin, enforcement off) keeps today's behaviour."""
    client, d, routes = addon_app
    _pin(monkeypatch, None)
    _fake_site(monkeypatch, routes)
    r = client.post("/api/addon/update/install", json={"license_key": "k"})
    assert r.status_code == 200, r.text
    assert r.json()["signature_warning"] is None
    assert (d / "experimental_addon.whl").read_bytes() == WHEEL
