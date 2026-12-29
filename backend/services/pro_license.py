"""Shared identity for the desktop client and the separately installed Pro addon."""

from __future__ import annotations

import os
import tempfile
import threading
import uuid
from collections.abc import Callable
from pathlib import Path

from fastapi import HTTPException

from utils import appdirs

_lock = threading.Lock()
# The addon subscribes while loaded to invalidate its offline grant on explicit rejection.
on_rejected: Callable[[str], None] | None = None


def installation_id() -> str:
    """Persist a random ID per data directory, independent of machine/user information."""
    path = Path(appdirs.data_dir()) / "pro-installation-id"
    with _lock:
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
                tmp.write(str(uuid.uuid4()).encode("ascii"))
            try:
                # Publish a fully written ID without overwriting another process's winner.
                os.link(tmp.name, path)
            except FileExistsError:
                pass
            finally:
                Path(tmp.name).unlink(missing_ok=True)
        value = uuid.UUID(path.read_text(encoding="ascii").strip())
        if value.version != 4:
            raise ValueError("Invalid installation ID")
        return str(value)


def license_headers(key: str) -> dict[str, str]:
    try:
        ident = installation_id()
    except (OSError, ValueError) as e:
        raise HTTPException(500, "Cannot read or save your Pro installation ID.") from e
    return {"x-license-key": key, "x-installation-id": ident}
