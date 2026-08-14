"""Registration, login and per-user AI header tests."""

from __future__ import annotations

import json

import httpx
import pytest
import respx
from conftest import register_with_captcha


async def _register(api: httpx.AsyncClient, username: str = "u1", password: str = "secret123"):
    return await register_with_captcha(api, username, password)


# --- auth flow -------------------------------------------------------------


def _fresh(api: httpx.AsyncClient) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=api._transport, base_url=api.base_url)


async def test_status_reports_unauthenticated_by_default(api: httpx.AsyncClient):
    async with _fresh(api) as fresh:
        body = (await fresh.get("/api/auth/status")).json()
        assert body == {"required": True, "authenticated": False, "is_admin": False}
        assert (await fresh.get("/api/documents")).status_code == 401


async def test_register_creates_a_session(api: httpx.AsyncClient):
    response = await _register(api)
    assert response.status_code == 201
    assert response.json() == {"required": True, "authenticated": True, "is_admin": False}
    assert (await api.get("/api/auth/status")).json()["authenticated"] is True
    assert (await api.get("/api/documents")).status_code == 200


async def test_duplicate_username_is_rejected(api: httpx.AsyncClient):
    await _register(api, "dup")
    response = await _register(api, "dup")
    assert response.status_code == 409


async def test_login_with_wrong_password_is_rejected(api: httpx.AsyncClient):
    await _register(api)
    async with _fresh(api) as fresh:
        response = await fresh.post(
            "/api/auth/login", json={"username": "u1", "password": "wrongpw"}
        )
        assert response.status_code == 401
        assert (await fresh.get("/api/documents")).status_code == 401


async def test_login_after_logout_restores_access(api: httpx.AsyncClient):
    await _register(api)
    assert (await api.post("/api/auth/logout")).status_code == 204
    assert (await api.get("/api/documents")).status_code == 401

    response = await api.post("/api/auth/login", json={"username": "u1", "password": "secret123"})
    assert response.status_code == 200
    assert (await api.get("/api/documents")).status_code == 200


async def test_session_cookie_is_httponly(api: httpx.AsyncClient):
    response = await _register(api)
    cookie = response.headers["set-cookie"].lower()
    assert "httponly" in cookie
    assert "samesite=lax" in cookie


async def test_change_password_requires_old_password(api: httpx.AsyncClient):
    await _register(api)
    bad = await api.post(
        "/api/auth/change-password",
        json={"old_password": "wrongold", "new_password": "newpass123"},
    )
    assert bad.status_code == 401

    ok = await api.post(
        "/api/auth/change-password",
        json={"old_password": "secret123", "new_password": "newpass123"},
    )
    assert ok.status_code == 204

    # The new password logs in; the old one no longer does.
    new_login = await api.post("/api/auth/login", json={"username": "u1", "password": "newpass123"})
    assert new_login.status_code == 200
    old_login = await api.post("/api/auth/login", json={"username": "u1", "password": "secret123"})
    assert old_login.status_code == 401


async def test_change_password_twice_uses_the_latest_password(api: httpx.AsyncClient):
    """After A->B, the next change must verify against B, not the stale A."""
    await _register(api)

    first = await api.post(
        "/api/auth/change-password",
        json={"old_password": "secret123", "new_password": "second123"},
    )
    assert first.status_code == 204

    # The current password is now "second123"; A must no longer work.
    stale = await api.post(
        "/api/auth/change-password",
        json={"old_password": "secret123", "new_password": "third123"},
    )
    assert stale.status_code == 401

    current = await api.post(
        "/api/auth/change-password",
        json={"old_password": "second123", "new_password": "third123"},
    )
    assert current.status_code == 204


async def test_health_stays_public(api: httpx.AsyncClient):
    async with _fresh(api) as fresh:
        assert (await fresh.get("/api/health")).status_code == 200


@pytest.mark.parametrize("payload", [{"username": ""}, {"password": "short"}, {"username": "a b"}])
async def test_invalid_credentials_are_rejected(api: httpx.AsyncClient, payload: dict):
    assert (await _register(api, **payload)).status_code in (400, 422)


# --- per-user data isolation -----------------------------------------------


async def test_documents_are_isolated_between_users(api: httpx.AsyncClient, pdf_bytes: bytes):
    await api.post("/api/documents", files={"file": ("a.pdf", pdf_bytes, "application/pdf")})

    # Second user has an empty library.
    async with _fresh(api) as other:
        await register_with_captcha(other, "u2")
        assert (await other.get("/api/documents")).json() == []

    assert len((await api.get("/api/documents")).json()) == 1


async def test_vocabulary_is_isolated_between_users(api: httpx.AsyncClient):
    await api.post("/api/vocabulary", json={"word": "attention"})

    async with _fresh(api) as other:
        await register_with_captcha(other, "u3")
        assert (await other.get("/api/vocabulary")).json() == []

    assert len((await api.get("/api/vocabulary")).json()) == 1


async def test_settings_are_per_user(api: httpx.AsyncClient):
    await api.put("/api/settings", json={"ai_model": "user-a-model"})
    assert (await api.get("/api/settings")).json()["ai_model"] == "user-a-model"

    async with _fresh(api) as other:
        await register_with_captcha(other, "u4")
        # A regular user starts blank: they never inherit the shared AI defaults.
        assert (await other.get("/api/settings")).json()["ai_model"] == ""


# --- custom AI headers -----------------------------------------------------

LUBAN_URL = "http://gateway.example.com/v1/some-model/chat/completions"


@respx.mock
async def test_custom_headers_are_sent_and_bearer_can_be_omitted(api: httpx.AsyncClient):
    """Internal gateways may authenticate purely via their own headers."""
    await api.put(
        "/api/settings",
        json={
            "ai_base_url": "http://gateway.example.com/v1/some-model",
            "ai_model": "some-model",
            "ai_auth_scheme": "none",
            "ai_extra_headers": "X-Trace-ID: abc\nX-UIN: crzaxchen|X-Token: tok123",
        },
    )
    # The AI engine now streams; return an SSE body so the request succeeds.
    stream = (
        f"data: {json.dumps({'choices': [{'delta': {'content': '译文'}}]})}\n\ndata: [DONE]\n\n"
    )
    route = respx.post(LUBAN_URL).mock(return_value=httpx.Response(200, text=stream))

    body = (await api.post("/api/translate", json={"text": "hello", "engine": "ai"})).json()
    assert body["translated_text"] == "译文"

    sent = route.calls.last.request.headers
    assert sent["X-Trace-ID"] == "abc"
    assert sent["X-UIN"] == "crzaxchen"
    assert sent["X-Token"] == "tok123"
    assert "authorization" not in sent


@respx.mock
async def test_bearer_and_custom_headers_can_coexist(api: httpx.AsyncClient):
    await api.put(
        "/api/settings",
        json={
            "ai_base_url": "http://gateway.example.com/v1/some-model",
            "ai_api_key": "key123",
            "ai_model": "some-model",
            "ai_auth_scheme": "bearer",
            "ai_extra_headers": "X-Trace-ID: abc",
        },
    )
    route = respx.post(LUBAN_URL).mock(
        return_value=httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})
    )
    await api.post("/api/translate", json={"text": "hello", "engine": "ai"})

    sent = route.calls.last.request.headers
    assert sent["authorization"] == "Bearer key123"
    assert sent["X-Trace-ID"] == "abc"


async def test_header_only_auth_counts_as_configured(api: httpx.AsyncClient):
    """Without an api_key the AI engine must still report itself available."""
    await api.put(
        "/api/settings",
        json={
            "ai_base_url": "http://gateway.example.com/v1/m",
            "ai_auth_scheme": "none",
            "ai_extra_headers": "X-Token: tok",
        },
    )
    engines = {e["name"]: e for e in (await api.get("/api/engines")).json()}
    assert engines["ai"]["available"] is True


async def test_malformed_header_lines_are_ignored(api: httpx.AsyncClient):
    from types import SimpleNamespace

    from app.user_config import UserConfig

    raw = "no-colon-here\n\n  \nX-Good: yes\n: novalue\nX-Empty:"
    assert UserConfig(SimpleNamespace(ai_extra_headers=raw)).ai_extra_headers == {"X-Good": "yes"}


async def test_invalid_auth_scheme_is_rejected(api: httpx.AsyncClient):
    response = await api.put("/api/settings", json={"ai_auth_scheme": "basic"})
    assert response.status_code == 422


async def test_settings_roundtrip_includes_headers(api: httpx.AsyncClient):
    await api.put(
        "/api/settings",
        json={"ai_extra_headers": "X-A: 1\nX-B: 2", "ai_auth_scheme": "none"},
    )
    body = (await api.get("/api/settings")).json()
    assert body["ai_extra_headers"] == "X-A: 1\nX-B: 2"
    assert body["ai_auth_scheme"] == "none"
