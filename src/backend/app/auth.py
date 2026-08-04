"""Password login backed by a signed cookie.

Chosen over HTTP Basic auth because Basic can only ever show the browser's own
credential dialog, which cannot be styled and has no clean way to log out.

A single shared password (`APP_PASSWORD`) fits the single-user design: there are
no user accounts to manage. When it is unset, authentication is disabled
entirely, so a trusted local deployment needs no configuration.

The cookie holds `issued_at:signature`, signed with HMAC-SHA256 over a secret
derived from the password. Nothing is stored server-side, so restarts do not log
anyone out, and changing the password invalidates every existing session.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time

from fastapi import Request

COOKIE_NAME = "pdft_session"
# Sessions last a week; long enough not to nag, short enough to bound a leak.
SESSION_MAX_AGE = 7 * 24 * 3600

# Paths reachable without a session: the login flow itself, plus health checks.
PUBLIC_PREFIXES = ("/api/auth/", "/api/health")


def _secret(password: str) -> bytes:
    """Derive the signing key from the password.

    Rotating the password therefore invalidates all outstanding cookies, which
    is the behaviour you want when revoking access.
    """
    return hashlib.sha256(f"pdftranslator:{password}".encode()).digest()


def is_enabled(password: str) -> bool:
    return bool(password)


def issue_token(password: str) -> str:
    issued_at = str(int(time.time()))
    signature = hmac.new(_secret(password), issued_at.encode(), hashlib.sha256).hexdigest()
    return f"{issued_at}:{signature}"


def verify_token(token: str | None, password: str) -> bool:
    if not token:
        return False
    issued_at, _, signature = token.partition(":")
    if not issued_at.isdigit() or not signature:
        return False

    expected = hmac.new(_secret(password), issued_at.encode(), hashlib.sha256).hexdigest()
    # compare_digest keeps the check constant-time against forged signatures.
    if not hmac.compare_digest(expected, signature):
        return False
    return (time.time() - int(issued_at)) < SESSION_MAX_AGE


def check_password(supplied: str, expected: str) -> bool:
    return hmac.compare_digest(supplied.encode(), expected.encode())


def request_is_authenticated(request: Request, password: str) -> bool:
    if not is_enabled(password):
        return True
    return verify_token(request.cookies.get(COOKIE_NAME), password)


def new_csrf_token() -> str:
    return secrets.token_urlsafe(16)
