"""PUBLIC_URL-driven security: Secure cookie, Host allowlist, email links."""

from __future__ import annotations

import httpx
import pytest
from conftest import fetch_challenge, register_with_captcha

from app.config import get_settings

_sent: list[str] = []


async def _fake_send(to: str, subject: str, text: str):
    _sent.append(text)


@pytest.fixture
def smtp_env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
    monkeypatch.setenv("SMTP_USER", "u@example.com")
    monkeypatch.setenv("SMTP_PASS", "secret")
    get_settings.cache_clear()
    _sent.clear()


def _fresh(api: httpx.AsyncClient, host: str | None = None) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=api._transport, base_url=f"http://{host or 'test.local'}")


async def _register(api: httpx.AsyncClient, username: str = "u1"):
    return await register_with_captcha(api, username)


async def test_cookie_is_secure_when_public_url_is_https(api: httpx.AsyncClient, monkeypatch):
    monkeypatch.setenv("PUBLIC_URL", "https://reader.example.com")
    get_settings.cache_clear()
    async with _fresh(api, "reader.example.com") as client:
        resp = await _register(client)
        assert "secure" in resp.headers["set-cookie"].lower()


async def test_cookie_not_secure_when_public_url_is_plain_http(api: httpx.AsyncClient, monkeypatch):
    monkeypatch.setenv("PUBLIC_URL", "http://reader.local")
    get_settings.cache_clear()
    async with _fresh(api, "reader.local") as client:
        resp = await _register(client)
        assert "secure" not in resp.headers["set-cookie"].lower()


async def test_wrong_host_is_rejected_when_public_url_set(api: httpx.AsyncClient, monkeypatch):
    monkeypatch.setenv("PUBLIC_URL", "https://reader.example.com")
    get_settings.cache_clear()
    async with _fresh(api, "reader.example.com") as client:
        resp = await client.get("/api/health", headers={"Host": "evil.example.net"})
        assert resp.status_code == 403
        resp = await client.get("/api/health", headers={"Host": "reader.example.com"})
        assert resp.status_code == 200


async def test_host_check_disabled_without_public_url(api: httpx.AsyncClient, monkeypatch):
    monkeypatch.setenv("PUBLIC_URL", "")
    get_settings.cache_clear()
    async with _fresh(api) as client:
        resp = await client.get("/api/health", headers={"Host": "anything.example"})
        assert resp.status_code == 200


async def test_reset_email_uses_public_url(api: httpx.AsyncClient, monkeypatch, smtp_env):
    monkeypatch.setattr("app.api.auth.emailing.send_mail", _fake_send)
    monkeypatch.setenv("PUBLIC_URL", "https://reader.example.com")
    get_settings.cache_clear()

    async with _fresh(api, "reader.example.com") as client:
        # Request a signup code; the fake sender captures it.
        solution = await fetch_challenge(client)
        await client.post("/api/auth/request-code", json={"email": "u@example.com", **solution})
        code = _sent[-1].split("是：")[1].split("\n")[0].strip()

        solution = await fetch_challenge(client)
        resp = await client.post(
            "/api/auth/register",
            json={
                "username": "u1",
                "password": "secret123",
                "email": "u@example.com",
                "code": code,
                **solution,
            },
        )
        assert resp.status_code == 201

        # Forgot sends a reset link that carries the public origin.
        solution = await fetch_challenge(client)
        await client.post("/api/auth/forgot", json={"email": "u@example.com", **solution})
        assert "https://reader.example.com/reset?token=" in _sent[-1]
