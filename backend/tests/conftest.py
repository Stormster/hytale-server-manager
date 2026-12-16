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
