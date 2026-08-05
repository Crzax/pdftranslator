"""Administrator endpoints and the registration switch."""

from __future__ import annotations

import httpx
import pytest

from app.config import get_settings


def _fresh(api: httpx.AsyncClient) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=api._transport, base_url=api.base_url)


async def _register(api: httpx.AsyncClient, username: str = "u1", password: str = "secret123"):
    return await api.post("/api/auth/register", json={"username": username, "password": password})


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
    finally:
        await admin.aclose()
