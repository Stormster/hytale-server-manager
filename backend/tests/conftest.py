"""Keep the test run away from the real app-data folders: modules resolve their
paths at import time, so point HSM_DATA_DIR at a temp dir before any import."""

import atexit
import os
import shutil
import tempfile

if not os.environ.get("HSM_DATA_DIR"):
    _data_dir = tempfile.mkdtemp(prefix="hsm-test-data-")
    os.environ["HSM_DATA_DIR"] = _data_dir
    atexit.register(shutil.rmtree, _data_dir, ignore_errors=True)


import pytest  # noqa: E402


@pytest.fixture(autouse=True)
def _no_crash_restarts(monkeypatch):
    """Many tests end fake servers by killing them, which services/autorestart
    rightly treats as a crash and would restart seconds later, inside another
    test. Block crash restarts everywhere; test_autorestart.py turns them on."""
    from services import autorestart

    monkeypatch.setattr(autorestart, "_shutting_down", True)
