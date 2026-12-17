"""Cloud-sync folder detection and the default servers folder."""

import pytest

from utils.cloud_sync import detect_cloud_sync

WIN_ENV = {
    "OneDrive": r"C:\Users\Sam\OneDrive",
    "OneDriveCommercial": r"C:\Users\Sam\OneDrive - Contoso",
}


@pytest.mark.parametrize(
    "path,provider",
    [
        (r"C:\Users\Sam\OneDrive\Documents\Hytale Servers", "OneDrive"),
        (r"c:\users\sam\onedrive\Hytale Servers", "OneDrive"),
        (r"C:\Users\Sam\OneDrive - Contoso\Servers", "OneDrive"),
        (r"C:\Users\Sam\Dropbox\Servers", "Dropbox"),
        (r"D:\Google Drive\Servers", "Google Drive"),
        (r"G:\My Drive\Servers", "Google Drive"),
        (r"C:\Users\Sam\iCloudDrive\Servers", "iCloud Drive"),
        (r"C:\Users\Sam\Hytale Servers", None),
        (r"C:\Users\Sam\OneDriveBackup\Servers", None),  # prefix, not a path component
        (r"C:\Users\Sam\Documents\Hytale Servers", None),
        ("", None),
    ],
)
def test_windows(path, provider):
    assert detect_cloud_sync(path, platform="win32", env=WIN_ENV) == provider


def test_windows_env_var_prefix_respects_component_boundaries():
    env = {"OneDrive": r"C:\Users\Sam\OneDrive"}
    assert detect_cloud_sync(r"C:\Users\Sam\OneDrive2\x", platform="win32", env=env) is None
    assert detect_cloud_sync(r"C:\Users\Sam\OneDrive\x", platform="win32", env=env) == "OneDrive"


def test_windows_consumer_env_var():
    env = {"OneDriveConsumer": r"D:\Cloud\Mine"}
    assert detect_cloud_sync(r"D:\Cloud\Mine\Servers", platform="win32", env=env) == "OneDrive"


def test_windows_no_env():
    assert detect_cloud_sync(r"C:\Users\Sam\Hytale Servers", platform="win32", env={}) is None


@pytest.mark.parametrize(
    "path,provider",
    [
        ("/home/sam/Dropbox/servers", "Dropbox"),
        ("/home/sam/OneDrive/servers", "OneDrive"),
        ("/home/sam/Google Drive/servers", "Google Drive"),
        ("/home/sam/pCloudDrive/servers", "pCloud"),
        ("/home/sam/Hytale Servers", None),
        ("/srv/hytale", None),
    ],
)
def test_linux(path, provider):
    assert detect_cloud_sync(path, platform="linux", env={}) == provider


def test_default_root_dir_is_outside_documents(monkeypatch):
    from api import settings_routes

    monkeypatch.setenv("USERPROFILE", r"C:\Users\Sam")
    for plat in ("win32", "linux"):
        monkeypatch.setattr(settings_routes.sys, "platform", plat)
        path = settings_routes.get_default_root_dir()
        assert "Documents" not in path
        assert path.endswith("Hytale Servers")


@pytest.mark.parametrize(
    "path,provider",
    [
        ("/Users/sam/Library/CloudStorage/OneDrive-Personal/servers", "OneDrive"),
        ("/Users/sam/Library/CloudStorage/GoogleDrive-sam@example.com/My Drive/x", "Google Drive"),
        ("/Users/sam/Library/CloudStorage/Dropbox/x", "Dropbox"),
        ("/Users/sam/Library/CloudStorage/Foo-bar/x", "Foo"),
        ("/Users/sam/Library/CloudStorage", "cloud storage"),
        ("/Users/sam/Library/Mobile Documents/com~apple~CloudDocs/x", "iCloud Drive"),
        ("/Users/sam/Hytale Servers", None),
        ("/Users/sam/Library/Application Support/x", None),
    ],
)
def test_macos(path, provider):
    assert detect_cloud_sync(path, platform="darwin", env={}) == provider
