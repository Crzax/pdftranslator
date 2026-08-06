"""Administrator endpoints and the registration switch."""

from __future__ import annotations

import httpx
import pytest
from conftest import register_with_captcha

from app.config import get_settings


def _fresh(api: httpx.AsyncClient) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=api._transport, base_url=api.base_url)


async def _register(api: httpx.AsyncClient, username: str = "u1", password: str = "secret123"):
    return await register_with_captcha(api, username, password)


async def _admin_client(api: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch):
    """Log in as the env-configured admin account (client stays open)."""
    monkeypatch.setenv("ADMIN_USERNAME", "root")
    monkeypatch.setenv("ADMIN_PASSWORD", "admin123456")
    get_settings.cache_clear()
    admin = _fresh(api)
    response = await admin.post(
        "/api/auth/login", json={"username": "root", "password": "admin123456"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["is_admin"] is True
    return admin


# --- admin bootstrap --------------------------------------------------------


async def test_admin_login_promotes_and_creates_account(api: httpx.AsyncClient, monkeypatch):
    admin = await _admin_client(api, monkeypatch)
    try:
        users = (await admin.get("/api/admin/users")).json()
        assert any(u["username"] == "root" and u["role"] == "admin" for u in users)
    finally:
        await admin.aclose()


async def test_admin_status_flags_is_admin(api: httpx.AsyncClient, monkeypatch):
    admin = await _admin_client(api, monkeypatch)
    try:
        assert (await admin.get("/api/auth/status")).json()["is_admin"] is True
    finally:
        await admin.aclose()


async def test_enforce_env_admin_demotes_stale_admins(api: httpx.AsyncClient, monkeypatch):
    """Only the .env account stays admin after a restart-style assertion."""
    from sqlalchemy import select

    from app.db import SessionLocal, enforce_env_admin
    from app.models import User

    # Two admins exist: one from the env, one promoted earlier by other means.
    admin = await _admin_client(api, monkeypatch)
    try:
        await admin.post(
            "/api/admin/users",
            json={"username": "stale", "password": "stale123", "role": "admin"},
        )
    finally:
        await admin.aclose()

    await enforce_env_admin()

    async with SessionLocal() as session:
        roles = dict((await session.execute(select(User.username, User.role))).all())
    assert roles["root"] == "admin"
    assert roles["stale"] == "user"


# --- user management --------------------------------------------------------


async def test_non_admin_cannot_access_admin_api(api: httpx.AsyncClient):
    await _register(api)
    response = await api.get("/api/admin/users")
    assert response.status_code == 403


async def test_admin_adds_and_disables_user(api: httpx.AsyncClient, monkeypatch):
    admin = await _admin_client(api, monkeypatch)
    try:
        created = await admin.post(
            "/api/admin/users", json={"username": "worker", "password": "pass123456"}
        )
        assert created.status_code == 201
        user_id = created.json()["id"]

        # Disable the user.
        disabled = await admin.patch(f"/api/admin/users/{user_id}", json={"is_active": False})
        assert disabled.status_code == 200
        assert disabled.json()["is_active"] is False

        # A disabled user cannot log in.
        async with _fresh(api) as other:
            login = await other.post(
                "/api/auth/login", json={"username": "worker", "password": "pass123456"}
            )
            assert login.status_code == 401
    finally:
        await admin.aclose()


async def test_admin_cannot_delete_self(api: httpx.AsyncClient, monkeypatch):
    admin = await _admin_client(api, monkeypatch)
    try:
        me = next(u for u in (await admin.get("/api/admin/users")).json() if u["role"] == "admin")
        response = await admin.delete(f"/api/admin/users/{me['id']}")
        assert response.status_code == 400
    finally:
        await admin.aclose()


async def test_admin_deletes_user_with_documents(api: httpx.AsyncClient, monkeypatch, pdf_bytes):
    """Deleting a user cascades their documents without a NOT NULL violation."""
    admin = await _admin_client(api, monkeypatch)
    try:
        await admin.post(
            "/api/admin/users",
            json={"username": "deleteme", "password": "pass123456"},
        )
        target_id = next(
            u["id"]
            for u in (await admin.get("/api/admin/users")).json()
            if u["username"] == "deleteme"
        )
        # The user uploads a document, so the delete must cascade its rows.
        async with _fresh(api) as user_client:
            await user_client.post(
                "/api/auth/login", json={"username": "deleteme", "password": "pass123456"}
            )
            boundary = "boundary"
            body = (
                (
                    f"--{boundary}\r\n"
                    'Content-Disposition: form-data; name="file"; filename="x.pdf"\r\n'
                    "Content-Type: application/pdf\r\n\r\n"
                ).encode()
                + pdf_bytes
                + f"\r\n--{boundary}--\r\n".encode()
            )
            upload = await user_client.post(
                "/api/documents",
                content=body,
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
            )
            assert upload.status_code == 201, upload.text

        response = await admin.delete(f"/api/admin/users/{target_id}")
        assert response.status_code == 204
        remaining = (await admin.get("/api/admin/users")).json()
        assert all(u["username"] != "deleteme" for u in remaining)
    finally:
        await admin.aclose()


# --- registration switch ----------------------------------------------------


async def test_registration_switch_blocks_new_signups(api: httpx.AsyncClient, monkeypatch):
    admin = await _admin_client(api, monkeypatch)

    # Turn registration off.
    response = await admin.put("/api/admin/config", json={"registration_open": False})
    assert response.status_code == 200
    assert response.json()["registration_open"] is False

    # A new user can no longer register, but the admin account still can.
    async with _fresh(api) as other:
        assert (await _register(other, "blocked")).status_code == 403
        login = await other.post(
            "/api/auth/login", json={"username": "root", "password": "admin123456"}
        )
        assert login.status_code == 200
    await admin.aclose()


# --- global AI config (admin-editable) --------------------------------------


async def test_admin_edits_global_config(api: httpx.AsyncClient, monkeypatch):
    admin = await _admin_client(api, monkeypatch)
    try:
        response = await admin.put(
            "/api/admin/config",
            json={"ai_base_url": "https://global.example.com/v1", "ai_model": "global-model"},
        )
        assert response.status_code == 200
        assert response.json()["ai_base_url"] == "https://global.example.com/v1"
        assert response.json()["ai_model"] == "global-model"
    finally:
        await admin.aclose()


async def test_regular_user_does_not_inherit_global_ai(api: httpx.AsyncClient, monkeypatch):
    admin = await _admin_client(api, monkeypatch)
    try:
        await admin.put(
            "/api/admin/config",
            json={"ai_base_url": "https://global.example.com/v1", "ai_model": "global-model"},
        )

        # A fresh regular user sees blank AI defaults, not the shared global ones.
        async with _fresh(api) as user:
            await _register(user, "regular")
            settings = (await user.get("/api/settings")).json()
            assert settings["ai_base_url"] == ""
            assert settings["ai_model"] == ""
            assert settings["allow_global_ai"] is False
    finally:
        await admin.aclose()


async def test_global_ai_grant_and_opt_in(api: httpx.AsyncClient, monkeypatch):
    """Once granted and opted in, a user gets the global AI config; the global
    config details themselves are never echoed back to the user."""

    from app.db import SessionLocal
    from app.models import User

    admin = await _admin_client(api, monkeypatch)
    try:
        # Set up a shared global AI config.
        await admin.put(
            "/api/admin/config",
            json={"ai_base_url": "https://global.example.com/v1", "ai_model": "global-model"},
        )

        # Create a user and grant them access to the global AI config.
        created = await admin.post(
            "/api/admin/users", json={"username": "granted", "password": "pass123456"}
        )
        user_id = created.json()["id"]
        await admin.patch(f"/api/admin/users/{user_id}", json={"allow_global_ai": True})

        # The user cannot yet see global details until they opt in.
        async with _fresh(api) as user:
            login = await user.post(
                "/api/auth/login", json={"username": "granted", "password": "pass123456"}
            )
            assert login.status_code == 200
            before = (await user.get("/api/settings")).json()
            assert before["allow_global_ai"] is True
            assert before["use_global_ai"] is False
            assert before["ai_base_url"] == ""  # not opted in yet

            # Opt in -> the account uses the global AI config internally, but its
            # details are never echoed back to the user.
            await user.put("/api/settings", json={"use_global_ai": True})
            after = (await user.get("/api/settings")).json()
            assert after["use_global_ai"] is True
            assert after["ai_base_url"] == ""
            assert after["ai_model"] == ""
            assert after["ai_key_set"] is False
            assert after["ai_extra_headers"] == ""

            # The service path resolves the granted user to the global config.
            from sqlalchemy import select as sa_select

            from app.models import GlobalConfig
            from app.user_config import UserConfig

            async with SessionLocal() as s:
                granted_user = await s.scalar(sa_select(User).where(User.username == "granted"))
                global_cfg = await s.get(GlobalConfig, 1)
            assert (
                UserConfig(granted_user, global_cfg).ai_base_url == "https://global.example.com/v1"
            )
            assert UserConfig(granted_user, global_cfg).ai_model == "global-model"

        # Revoking the grant flips the opt-in back off.
        await admin.patch(f"/api/admin/users/{user_id}", json={"allow_global_ai": False})
        async with _fresh(api) as user:
            login = await user.post(
                "/api/auth/login", json={"username": "granted", "password": "pass123456"}
            )
            settings = (await user.get("/api/settings")).json()
            assert settings["allow_global_ai"] is False
            assert settings["use_global_ai"] is False
            assert settings["ai_base_url"] == ""
    finally:
        await admin.aclose()


async def test_global_ai_overrides_user_auth_scheme(api: httpx.AsyncClient, monkeypatch):
    """A user's own ai_auth_scheme default ("bearer") must not mask the global
    "none" once they opt in — otherwise the AI endpoint looks unconfigured."""
    from sqlalchemy import select as sa_select

    from app.db import SessionLocal
    from app.models import GlobalConfig, User

    admin = await _admin_client(api, monkeypatch)
    try:
        await admin.put(
            "/api/admin/config",
            json={
                "ai_base_url": "https://global.example.com/v1",
                "ai_model": "global-model",
                "ai_auth_scheme": "none",
                "ai_extra_headers": "X-Token: secret",
            },
        )
        created = await admin.post(
            "/api/admin/users", json={"username": "scheme-user", "password": "pass123456"}
        )
        user_id = created.json()["id"]
        await admin.patch(f"/api/admin/users/{user_id}", json={"allow_global_ai": True})
        async with _fresh(api) as user:
            await user.post(
                "/api/auth/login", json={"username": "scheme-user", "password": "pass123456"}
            )
            await user.put("/api/settings", json={"use_global_ai": True})

        async with SessionLocal() as s:
            user_row = await s.scalar(sa_select(User).where(User.username == "scheme-user"))
            global_cfg = await s.get(GlobalConfig, 1)
            from app.user_config import UserConfig

            cfg = UserConfig(user_row, global_cfg)
        # The user's default "bearer" must NOT shadow the global "none".
        assert cfg.ai_auth_scheme == "none"
        assert cfg.ai_extra_headers_raw == "X-Token: secret"
        assert cfg.ai_base_url == "https://global.example.com/v1"
    finally:
        await admin.aclose()
