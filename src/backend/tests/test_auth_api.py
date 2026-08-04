"""Login and custom AI header tests."""

from __future__ import annotations

import httpx
import pytest
import respx


@pytest.fixture
async def secured_api(tmp_path, monkeypatch):
    """An app instance with a password configured."""
    import importlib

    monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("APP_PASSWORD", "s3cret")
    monkeypatch.setenv("AI_API_KEY", "")

    from app import config

    config.get_settings.cache_clear()
    from app import db as db_module
    from app import runtime_config

    importlib.reload(db_module)
    runtime_config._runtime = None
    from app.services import library, translator

    importlib.reload(library)
    importlib.reload(translator)
    from app import main as main_module

    importlib.reload(main_module)

    from asgi_lifespan import LifespanManager

    async with LifespanManager(main_module.create_app()) as manager:
        transport = httpx.ASGITransport(app=manager.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            yield client

    config.get_settings.cache_clear()
    runtime_config._runtime = None


# --- login flow ------------------------------------------------------------


async def test_status_reports_that_login_is_required(secured_api: httpx.AsyncClient):
    body = (await secured_api.get("/api/auth/status")).json()
    assert body == {"required": True, "authenticated": False}


async def test_api_is_blocked_before_login(secured_api: httpx.AsyncClient):
    response = await secured_api.get("/api/documents")
    assert response.status_code == 401
    assert response.json()["detail"] == "请先登录"


async def test_health_stays_public_for_container_probes(secured_api: httpx.AsyncClient):
    assert (await secured_api.get("/api/health")).status_code == 200


async def test_wrong_password_is_rejected(secured_api: httpx.AsyncClient):
    response = await secured_api.post("/api/auth/login", json={"password": "wrong"})
    assert response.status_code == 401
    assert "密码错误" in response.json()["detail"]
    # A failed attempt must not hand out a session.
    assert (await secured_api.get("/api/documents")).status_code == 401


async def test_login_grants_access(secured_api: httpx.AsyncClient):
    response = await secured_api.post("/api/auth/login", json={"password": "s3cret"})
    assert response.status_code == 200
    assert response.json() == {"required": True, "authenticated": True}

    # The cookie is stored by the client, so subsequent calls succeed.
    assert (await secured_api.get("/api/documents")).status_code == 200
    assert (await secured_api.get("/api/auth/status")).json()["authenticated"] is True


async def test_session_cookie_is_httponly(secured_api: httpx.AsyncClient):
    response = await secured_api.post("/api/auth/login", json={"password": "s3cret"})
    cookie_header = response.headers["set-cookie"].lower()
    assert "httponly" in cookie_header
    assert "samesite=lax" in cookie_header
    # The password must never appear in the cookie.
    assert "s3cret" not in cookie_header


async def test_logout_revokes_access(secured_api: httpx.AsyncClient):
    await secured_api.post("/api/auth/login", json={"password": "s3cret"})
    assert (await secured_api.post("/api/auth/logout")).status_code == 204
    assert (await secured_api.get("/api/documents")).status_code == 401


async def test_forged_cookie_is_rejected(secured_api: httpx.AsyncClient):
    from app import auth

    secured_api.cookies.set(auth.COOKIE_NAME, "9999999999:deadbeef")
    assert (await secured_api.get("/api/documents")).status_code == 401


async def test_login_is_not_required_when_no_password_is_set(api: httpx.AsyncClient):
    """The default fixture configures no password, so the app stays open."""
    body = (await api.get("/api/auth/status")).json()
    assert body == {"required": False, "authenticated": True}
    assert (await api.get("/api/documents")).status_code == 200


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
    route = respx.post(LUBAN_URL).mock(
        return_value=httpx.Response(200, json={"choices": [{"message": {"content": "译文"}}]})
    )

    body = (await api.post("/api/translate", json={"text": "hello", "engine": "ai"})).json()
    assert body["translated_text"] == "译文"

    sent = route.calls.last.request.headers
    # Both newline- and pipe-separated pairs must be parsed.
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
    await api.put(
        "/api/settings",
        json={
            "ai_base_url": "http://gateway.example.com/v1/m",
            "ai_auth_scheme": "none",
            "ai_extra_headers": "no-colon-here\n\n  \nX-Good: yes\n: novalue\nX-Empty:",
        },
    )
    from app.runtime_config import get_runtime_config

    assert get_runtime_config().ai_extra_headers == {"X-Good": "yes"}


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
