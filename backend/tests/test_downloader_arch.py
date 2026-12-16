"""Downloader binary choice by CPU: only linux-amd64 is published, so other
architectures get a clear error instead of a wrong binary."""

import services.downloader as dl


def test_amd64_machines_get_amd64_binary(monkeypatch):
    monkeypatch.setattr(dl.sys, "platform", "linux")
    for machine in ("x86_64", "AMD64"):
        monkeypatch.setattr(dl.platform, "machine", lambda m=machine: m)
        assert dl.get_downloader_exe() == "hytale-downloader-linux-amd64"
        assert dl.downloader_unsupported_reason() is None


def test_arm64_linux_warns_but_still_tries(monkeypatch, capsys):
    monkeypatch.setattr(dl.sys, "platform", "linux")
    monkeypatch.setattr(dl.platform, "machine", lambda: "aarch64")
    reason = dl.downloader_unsupported_reason()
    assert reason and "aarch64" in reason and "x86-64" in reason and "box64" in reason
    # Missing binary is the only failure here, not the architecture.
    monkeypatch.setattr(dl, "has_downloader", lambda: False)
    ok, err = dl.check_downloader_runnable()
    assert not ok and "missing" in err.lower()
    assert "Warning" in capsys.readouterr().err


def test_arm64_fetch_warns_and_downloads_anyway(monkeypatch):
    monkeypatch.setattr(dl.sys, "platform", "linux")
    monkeypatch.setattr(dl.platform, "machine", lambda: "arm64")
    attempted = []

    def fake_get(*a, **k):
        attempted.append(a)
        raise RuntimeError("network stopped here")

    monkeypatch.setattr(dl.requests, "get", fake_get)
    status, done = [], []
    dl.fetch_downloader(on_status=status.append, on_done=lambda ok, msg: done.append(ok)).join(5)
    assert attempted, "must still try the download"
    assert any("Warning" in m for m in status)


def test_windows_unchanged(monkeypatch):
    monkeypatch.setattr(dl.sys, "platform", "win32")
    assert dl.get_downloader_exe() == "hytale-downloader-windows-amd64.exe"
    assert dl.downloader_unsupported_reason() is None
