"""
Ed25519 signature checks for the Experimental addon wheel.

A signature covers the wheel's SHA-256 digest, either the 32 raw digest bytes or
the 64-char lowercase hex string (both are accepted, as before).

Trust model
- PINNED_ADDON_PUBLIC_KEY_B64 is the release signing key, shipped in this build.
  While it is set, a public key sent by the update server is never trusted.
- While it is None (today), update installs keep the previous behaviour: a
  signature is checked against the key in the same server response, which proves
  integrity in transit at most, not who built the wheel.
- ENFORCE_ADDON_SIGNATURE (default False) decides what happens to an install that
  has no valid signature from the pinned key:
    off -> log a warning, install anyway, and return a warning for the UI;
    on  -> refuse the install.
  The UI warning is only returned while a key is pinned. With no key pinned
  nothing can be verified, so an unverified install is only logged.
  HSM_ENFORCE_ADDON_SIGNATURE=1 can switch enforcement on for testing; nothing in
  the environment can switch it off.

Turning enforcement on (owner):
1. Put the release signing key's raw 32-byte Ed25519 public key, base64-encoded,
   in PINNED_ADDON_PUBLIC_KEY_B64 (tests/test_addon_signature.py checks it parses).
2. Make sure /api/addon/update/check returns a `signature` for every published
   release, made with the matching private key over the wheel's SHA-256.
3. Ship one release with the pinned key and enforcement still off; check the
   backend log shows no "[addon-signature] WARNING" on update installs.
4. Set ENFORCE_ADDON_SIGNATURE = True and ship. Manual .whl uploads then need a
   `signature` form field (the UI has no input for it yet).
"""

from __future__ import annotations

import base64
import binascii
import os
import sys
from dataclasses import dataclass

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import HTTPException

# Base64 of the raw 32-byte Ed25519 public key that signs addon releases.
# None = no key pinned yet (no key material was found in the repo or its history).
PINNED_ADDON_PUBLIC_KEY_B64: str | None = None

# Refuse addon installs without a valid signature from the pinned key.
# Off until the owner has confirmed every published release is signed.
ENFORCE_ADDON_SIGNATURE: bool = False

ENFORCE_ENV = "HSM_ENFORCE_ADDON_SIGNATURE"

KEY_PINNED = "pinned"
KEY_SERVER = "server"


@dataclass(frozen=True)
class SignatureCheck:
    """Outcome of an install's signature check (when the install is allowed)."""

    verified: bool
    """A signature checked out against a key (see key_source)."""
    key_source: str | None
    """KEY_PINNED, KEY_SERVER (legacy, no pinned key), or None when not verified."""
    warning: str | None
    """Short user-facing text when the wheel is not verified against the pinned key.
    Always None while no key is pinned (those cases are logged only)."""


def enforcement_enabled(environ=None) -> bool:
    environ = os.environ if environ is None else environ
    return ENFORCE_ADDON_SIGNATURE or (environ.get(ENFORCE_ENV) or "").strip() == "1"


def _log(msg: str) -> None:
    print(f"[addon-signature] {msg}", file=sys.stderr, flush=True)


def _load_public_key(key_b64: str) -> Ed25519PublicKey:
    return Ed25519PublicKey.from_public_bytes(base64.b64decode(key_b64, validate=True))


def _payloads(sha256_hex: str) -> list[bytes]:
    payloads: list[bytes] = []
    try:
        payloads.append(bytes.fromhex(sha256_hex))
    except ValueError:
        pass
    payloads.append(sha256_hex.encode("ascii"))
    return payloads


def _signature_matches(pub: Ed25519PublicKey, signature_b64: str, sha256_hex: str) -> bool:
    try:
        sig = base64.b64decode(signature_b64, validate=True)
    except (binascii.Error, ValueError):
        return False
    for payload in _payloads(sha256_hex):
        try:
            pub.verify(sig, payload)
            return True
        except InvalidSignature:
            continue
        except Exception:
            continue
    return False


def _not_verified(reason: str, enforce: bool) -> SignatureCheck:
    if enforce:
        _log(f"REFUSED: {reason}")
        raise HTTPException(400, f"{reason} Install refused: addon signature enforcement is on.")
    _log(f"WARNING: {reason} Installing anyway (signature enforcement is off).")
    return SignatureCheck(verified=False, key_source=None, warning=reason)


_NOT_PINNED = object()


def check_addon_signature(
    *,
    sha256_hex: str,
    signature_b64: str | None,
    server_public_key_b64: str | None = None,
    manual: bool = False,
    pinned_key_b64: str | None | object = _NOT_PINNED,
    enforce: bool | None = None,
) -> SignatureCheck:
    """Check a downloaded/uploaded wheel's signature before it replaces the installed addon.

    Returns a SignatureCheck when the install may go ahead; raises HTTPException when
    it must not. `manual` is True for a user-uploaded wheel (no server metadata).
    """
    pinned = PINNED_ADDON_PUBLIC_KEY_B64 if pinned_key_b64 is _NOT_PINNED else pinned_key_b64
    pinned = (pinned or "").strip() or None  # type: ignore[union-attr]
    enforce = enforcement_enabled() if enforce is None else enforce
    sig = (signature_b64 or "").strip()
    server_key = (server_public_key_b64 or "").strip()
    sha = (sha256_hex or "").strip().lower()

    if pinned:
        try:
            pub = _load_public_key(pinned)
        except Exception as e:
            _log(f"Pinned addon public key is invalid: {e}")
            raise HTTPException(500, "This build's pinned addon signing key is invalid.") from e
        if server_key and server_key != pinned:
            _log("Update server sent a public key that differs from the pinned key; ignoring it.")
        if not sig:
            return _not_verified("This addon package is not signed.", enforce)
        if _signature_matches(pub, sig, sha):
            return SignatureCheck(verified=True, key_source=KEY_PINNED, warning=None)
        return _not_verified(
            "This addon package's signature does not match the release key.", enforce
        )

    # No pinned key in this build.
    if enforce:
        _log("REFUSED: enforcement is on but no public key is pinned.")
        raise HTTPException(
            500,
            "Addon signature enforcement is on, but this build has no pinned signing key.",
        )

    if manual:
        _log(
            "WARNING: Manual addon install could not be verified (this build has no "
            "pinned signing key). Installing anyway."
        )
        return SignatureCheck(verified=False, key_source=None, warning=None)

    # Update install without a pinned key: same rules as before this module existed.
    if not sig and not server_key:
        _log(
            "WARNING: This addon package is not signed. Installing anyway (no pinned key, enforcement off)."
        )
        return SignatureCheck(verified=False, key_source=None, warning=None)
    if not sig or not server_key:
        raise HTTPException(502, "Update metadata missing signature or public key")
    try:
        base64.b64decode(sig, validate=True)
        server_pub = _load_public_key(server_key)
    except Exception as e:
        raise HTTPException(502, f"Invalid signature metadata from update service: {e}") from e
    if _signature_matches(server_pub, sig, sha):
        _log("Signature verified with the key sent by the update server (no pinned key yet).")
        return SignatureCheck(verified=True, key_source=KEY_SERVER, warning=None)
    raise HTTPException(400, "Addon signature verification failed")
