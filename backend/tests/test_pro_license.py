import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import HTTPException

import plugin_loader
from api import addon_routes, info
from services import hytalemanager_client as client
from services import pro_license, settings


@pytest.fixture(autouse=True)
def storage(tmp_path, monkeypatch):
    monkeypatch.setenv("HSM_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(settings, "get_experimental_addon_license_key", lambda: "test-key")
    monkeypatch.setattr(info, "_addon_update_cache", None)


def test_same_random_installation_id_across_concurrent_calls_and_restarts(tmp_path):
    with ThreadPoolExecutor(max_workers=8) as pool:
        ids = set(pool.map(lambda _: pro_license.installation_id(), range(16)))
    assert len(ids) == 1
    assert uuid.UUID(ids.pop()).version == 4
    assert (tmp_path / "pro-installation-id").read_text() == pro_license.installation_id()


def test_corrupt_installation_does_not_consume_another_slot(tmp_path):
    (tmp_path / "pro-installation-id").write_text("broken")
    with pytest.raises(HTTPException):
        pro_license.license_headers("test-key")


def test_every_license_and_download_request_uses_headers_only(monkeypatch):
    calls = []

    class Response:
        status_code = 200

        def json(self):
            return {"valid": True, "update_available": False}

    def fake_get(url, **kwargs):
        calls.append((url, kwargs))
        return Response()

    monkeypatch.setattr(client.requests, "get", fake_get)
    addon_routes.verify_experimental_license_post(
        addon_routes.VerifyLicenseBody(license_key="test-key")
    )
    addon_routes.check_experimental_addon_update()
    addon_routes.install_experimental_addon_from_site(addon_routes.InstallFromSiteBody())
    info._get_experimental_addon_update_snapshot()
    assert len(calls) == 4
    for url, kwargs in calls:
        assert "test-key" not in url and "test-key" not in str(kwargs["params"])
        assert kwargs["headers"] == {
            "x-license-key": "test-key",
            "x-installation-id": pro_license.installation_id(),
        }
        assert kwargs["allow_redirects"] is False


@pytest.mark.parametrize("code", [401, 403, 429, 503])
def test_only_authoritative_rejections_invalidate_the_active_addon(monkeypatch, code):
    rejected = []
    monkeypatch.setattr(pro_license, "on_rejected", rejected.append)

    class Response:
        status_code = code

        def json(self):
            return {"error": "activation_limit" if code == 403 else "invalid_license"}

    monkeypatch.setattr(client.requests, "get", lambda *args, **kwargs: Response())
    with pytest.raises(HTTPException) as error:
        addon_routes.check_experimental_addon_update()
    assert error.value.status_code == (code if code != 503 else 502)
    assert rejected == (["test-key"] if code in (401, 403) else [])


def test_no_features_does_not_show_as_loaded(monkeypatch, tmp_path):
    class Rejected:
        def register(self, app, license_key):
            return []

    (tmp_path / "experimental_addon.whl").touch()
    monkeypatch.setattr(plugin_loader, "_get_addons_dir", lambda: tmp_path)
    monkeypatch.setattr(plugin_loader, "_load_addon_module", lambda _: Rejected())
    monkeypatch.setattr(plugin_loader, "experimental_addon_loaded", False)
    monkeypatch.setattr(plugin_loader, "experimental_addon_features", [])
    assert not plugin_loader.load_experimental_addon(None)
    assert not plugin_loader.experimental_addon_loaded


def test_clearing_a_saved_key_invalidates_its_grant(monkeypatch):
    rejected = []
    monkeypatch.setattr(pro_license, "on_rejected", rejected.append)
    monkeypatch.setattr(settings, "load", lambda: {"experimental_addon_license_key": "saved"})
    monkeypatch.setattr(settings, "_save", lambda _: None)
    settings.set_experimental_addon_license_key("")
    assert rejected == ["saved"]


def test_frozen_build_does_not_pass_reserved_key_to_previous_wheels(monkeypatch, tmp_path):
    (tmp_path / "experimental_addon.whl").touch()
    monkeypatch.setattr(plugin_loader, "_get_addons_dir", lambda: tmp_path)
    monkeypatch.setattr(plugin_loader.sys, "frozen", True, raising=False)
    monkeypatch.setattr(settings, "get_experimental_addon_license_key", lambda: "dev")
    monkeypatch.setattr(plugin_loader, "_load_addon_module", lambda _: pytest.fail("loaded wheel"))
    assert not plugin_loader.load_experimental_addon(None)


@pytest.mark.parametrize("body", [None, {"error": "access_denied"}, []])
def test_proxy_denial_does_not_revoke_offline_access(monkeypatch, body):
    rejected = []
    monkeypatch.setattr(pro_license, "on_rejected", rejected.append)

    class Response:
        status_code = 403

        def json(self):
            if body is None:
                raise ValueError("proxy HTML")
            return body

    monkeypatch.setattr(client.requests, "get", lambda *args, **kwargs: Response())
    with pytest.raises(HTTPException):
        addon_routes.check_experimental_addon_update()
    assert not rejected


def test_info_reports_same_request_revocation(monkeypatch):
    monkeypatch.setattr(plugin_loader, "experimental_addon_features", ["json_checker"])
    monkeypatch.setattr(plugin_loader, "experimental_addon_loaded", True)
    monkeypatch.setattr(
        info,
        "get_java_status",
        lambda **kwargs: {"ok": True, "message": "", "path": "", "major": 25},
    )

    def revoke():
        plugin_loader.experimental_addon_features = []
        plugin_loader.experimental_addon_loaded = False
        return {}

    monkeypatch.setattr(info, "_get_experimental_addon_update_snapshot", revoke)
    snapshot = info.info()
    assert not snapshot["experimental_addon_loaded"]
    assert snapshot["experimental_addon_features"] == []
