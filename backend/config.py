"""
Application-wide constants and configuration.

Path resolution has moved to utils/paths.py (resolve_root / resolve_instance).
This module only holds static constants.
"""

import os

# ---------------------------------------------------------------------------
# Manager metadata
# ---------------------------------------------------------------------------

MANAGER_VERSION = "4.0.2"
APP_NAME = "Hytale Server Manager"
GITHUB_REPO = "Stormster/hytale-server-manager"
REPORT_URL = "https://github.com/Stormster/hytale-server-manager/issues"


def is_remote_enabled() -> bool:
    """True when HSM_ENABLE_REMOTE=1 (dev-only remote management UI and API)."""
    return os.environ.get("HSM_ENABLE_REMOTE", "").strip() == "1"


# ---------------------------------------------------------------------------
# Hytale downloader / server paths (relative names only)
# ---------------------------------------------------------------------------

DOWNLOADER_WINDOWS = "hytale-downloader-windows-amd64.exe"
DOWNLOADER_LINUX = "hytale-downloader-linux-amd64"
# Downloader builds known to exist, by platform.machine() (lowercased). Hytale only
# publishes linux-amd64 today; add an arm64 entry here when one is released.
DOWNLOADER_LINUX_BY_ARCH = {
    "x86_64": DOWNLOADER_LINUX,
    "amd64": DOWNLOADER_LINUX,
}
DOWNLOADER_ZIP_URL = "https://downloader.hytale.com/hytale-downloader.zip"
CREDENTIALS_FILE = ".hytale-downloader-credentials.json"
VERSION_FILE = "server_version.txt"
PATCHLINE_FILE = "server_patchline.txt"
BACKUP_DIR = "backups"
SERVER_DIR = "Server"
SERVER_JAR = os.path.join(SERVER_DIR, "HytaleServer.jar")
