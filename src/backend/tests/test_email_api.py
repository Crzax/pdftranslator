"""Email verification registration and password reset."""

from __future__ import annotations

import httpx
import pytest
from conftest import fetch_challenge

from app.config import get_settings

_sent: list[tuple[str, str, str]] = []


async def _fake_send(to: str, subject: str, text: str):
    """Capture what would have been emailed instead of calling SMTP."""
    _sent.append((to, subject, text))


@pytest.fixture
def smtp_env(monkeypatch: pytest.MonkeyPatch):
    """Turn on SMTP config so self-signup requires an email code."""
    monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
    monkeypatch.setenv("SMTP_USER", "u@example.com")
    monkeypatch.setenv("SMTP_PASS", "secret")
    get_settings.cache_clear()
    _sent.clear()
    return


def _fresh(api: httpx.AsyncClient) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=api._transport, base_url=api.base_url)


def _latest_code() -> str:
    _, _, text = _sent[-1]
    return text.split("是：")[1].split("\n")[0].strip()


def _latest_reset_token() -> str:
    import re

    _, _, text = _sent[-1]
    match = re.search(r"[A-Za-z0-9_-]{32,}", text)
    assert match, f"no token in email: {text!r}"
    return match.group(0)


async def _request_code(api: httpx.AsyncClient, email: str):
    """Send a verification email, solving the arithmetic human-check first."""
    solution = await fetch_challenge(api)
    return await api.post(
        "/api/auth/request-code",
        json={"email": email, **solution},
    )


async def _forgot(api: httpx.AsyncClient, email: str):
    """Request a password reset, solving the human-check first."""
    solution = await fetch_challenge(api)
    return await api.post("/api/auth/forgot", json={"email": email, **solution})


async def test_register_requires_code_when_smtp_configured(
    api: httpx.AsyncClient, monkeypatch, smtp_env
):
    from sqlalchemy import select

    from app.db import SessionLocal
    from app.models import User

    monkeypatch.setattr("app.api.auth.emailing.send_mail", _fake_send)
    resp = await _request_code(api, "new@example.com")
    assert resp.status_code == 204

    solution = await fetch_challenge(api)
    resp = await api.post(
        "/api/auth/register",
        json={
            "username": "ema",
            "password": "secret123",
            "email": "new@example.com",
            "code": _latest_code(),
            **solution,
        },
    )
    assert resp.status_code == 201

    async with SessionLocal() as s:
        user = await s.scalar(select(User).where(User.username == "ema"))
        assert user.email == "new@example.com"
        assert user.email_verified is True


async def test_register_without_smtp_still_needs_human_check(api: httpx.AsyncClient, monkeypatch):
    # No SMTP -> no email code required, but the human-check still gates
    # account creation so a script cannot bulk-register.
    solution = await fetch_challenge(api)
    resp = await api.post(
        "/api/auth/register",
        json={"username": "plain", "password": "secret123", **solution},
    )
    assert resp.status_code == 201


async def test_register_rejects_missing_human_check(api: httpx.AsyncClient, monkeypatch):
    # A script that skips the human-check entirely is refused.
    resp = await api.post(
        "/api/auth/register", json={"username": "script", "password": "secret123"}
    )
    assert resp.status_code == 400
    assert "人机" in resp.json()["detail"]


async def test_request_code_rejects_missing_human_check(
    api: httpx.AsyncClient, monkeypatch, smtp_env
):
    monkeypatch.setattr("app.api.auth.emailing.send_mail", _fake_send)
    # Without a solved challenge, no verification email is sent.
    resp = await api.post("/api/auth/request-code", json={"email": "spam@example.com"})
    assert resp.status_code == 400
    assert _sent == []


async def test_register_rejects_duplicate_email(api: httpx.AsyncClient, monkeypatch, smtp_env):
    monkeypatch.setattr("app.api.auth.emailing.send_mail", _fake_send)
    await _request_code(api, "dup@example.com")
    solution = await fetch_challenge(api)
    resp = await api.post(
        "/api/auth/register",
        json={
            "username": "first",
            "password": "secret123",
            "email": "dup@example.com",
            "code": _latest_code(),
            **solution,
        },
    )
    assert resp.status_code == 201

    # A second account may not bind the same email.
    await _request_code(api, "dup@example.com")
    solution = await fetch_challenge(api)
    resp = await api.post(
        "/api/auth/register",
        json={
            "username": "second",
            "password": "secret123",
            "email": "dup@example.com",
            "code": _latest_code(),
            **solution,
        },
    )
    assert resp.status_code == 409
    assert "邮箱" in resp.json()["detail"]


async def test_register_rejects_bad_code(api: httpx.AsyncClient, monkeypatch, smtp_env):
    monkeypatch.setattr("app.api.auth.emailing.send_mail", _fake_send)
    await _request_code(api, "x@example.com")
    solution = await fetch_challenge(api)
    resp = await api.post(
        "/api/auth/register",
        json={
            "username": "bad",
            "password": "secret123",
            "email": "x@example.com",
            "code": "000000",
            **solution,
        },
    )
    assert resp.status_code == 400


async def test_forgot_and_reset_roundtrip(api: httpx.AsyncClient, monkeypatch, smtp_env):

    monkeypatch.setattr("app.api.auth.emailing.send_mail", _fake_send)
    resp = await _request_code(api, "f@example.com")
    assert resp.status_code == 204
    code = _latest_code()

    solution = await fetch_challenge(api)
    resp = await api.post(
        "/api/auth/register",
        json={
            "username": "forgot",
            "password": "secret123",
            "email": "f@example.com",
            "code": code,
            **solution,
        },
    )
    assert resp.status_code == 201

    resp = await _forgot(api, "f@example.com")
    assert resp.status_code == 204
    token = _latest_reset_token()
    assert token

    resp = await api.post("/api/auth/reset", json={"token": token, "password": "newpass123"})
    assert resp.status_code == 200

    async with _fresh(api) as fresh:
        assert (
            await fresh.post(
                "/api/auth/login", json={"username": "forgot", "password": "newpass123"}
            )
        ).status_code == 200
        assert (
            await fresh.post(
                "/api/auth/login", json={"username": "forgot", "password": "secret123"}
            )
        ).status_code == 401
