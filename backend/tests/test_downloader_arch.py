"""Downloader binary choice by CPU: only linux-amd64 is published, so other
architectures get a clear error instead of a wrong binary."""

import services.downloader as dl


def test_amd64_machines_get_amd64_binary(monkeypatch):
    monkeypatch.setattr(dl.sys, "platform", "linux")
    for machine in ("x86_64", "AMD64"):
        monkeypatch.setattr(dl.platform, "machine", lambda m=machine: m)
        assert dl.get_downloader_exe() == "hytale-downloader-linux-amd64"
        assert dl.downloader_unsupported_reason() is None


def test_arm64_linux_is_unsupported_with_clear_message(monkeypatch):
    monkeypatch.setattr(dl.sys, "platform", "linux")
    monkeypatch.setattr(dl.platform, "machine", lambda: "aarch64")
    reason = dl.downloader_unsupported_reason()
    assert reason and "aarch64" in reason and "x86-64" in reason
    ok, err = dl.check_downloader_runnable()
    assert not ok and err == reason


def test_fetch_reports_unsupported_arch_without_network(monkeypatch):
    monkeypatch.setattr(dl.sys, "platform", "linux")
    monkeypatch.setattr(dl.platform, "machine", lambda: "arm64")

    def no_network(*a, **k):
        raise AssertionError("must not download on an unsupported CPU")

    monkeypatch.setattr(dl.requests, "get", no_network)
    done = []
    dl.fetch_downloader(on_done=lambda ok, msg: done.append((ok, msg))).join(5)
    assert done and done[0][0] is False and "arm64" in done[0][1]


def test_windows_unchanged(monkeypatch):
    monkeypatch.setattr(dl.sys, "platform", "win32")
    assert dl.get_downloader_exe() == "hytale-downloader-windows-amd64.exe"
    assert dl.downloader_unsupported_reason() is None
