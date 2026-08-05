"""Per-user authentication: register, login, and a signed session cookie.

Sessions hold `user_id:issued_at:signature`, signed with HMAC-SHA256 over a
secret persisted in `DATA_DIR/secret.key` (or `AUTH_SECRET`). Passwords are
hashed with PBKDF2 so the DB never stores a usable credential.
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

# Paths reachable without a session: the auth flow itself, plus health checks.
PUBLIC_PREFIXES = ("/api/auth/", "/api/health")

_PBKDF2_ITERATIONS = 200_000


def _secret() -> bytes:
    """The signing key. Loaded lazily so tests can point DATA_DIR elsewhere."""
    from app.config import get_settings
    from app.db import get_secret

    return get_secret(get_settings().data_dir)


def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256", password.encode(), bytes.fromhex(salt), _PBKDF2_ITERATIONS
    )
    return f"{salt}${digest.hex()}"


def check_password(supplied: str, stored: str) -> bool:
    salt, _, digest = stored.partition("$")
    expected = hashlib.pbkdf2_hmac(
        "sha256", supplied.encode(), bytes.fromhex(salt), _PBKDF2_ITERATIONS
    )
    return hmac.compare_digest(expected.hex(), digest)


def issue_token(user_id: int) -> str:
    issued_at = str(int(time.time()))
    signed = hmac.new(_secret(), f"{user_id}:{issued_at}".encode(), hashlib.sha256).hexdigest()
    return f"{user_id}:{issued_at}:{signed}"


def verify_token(token: str | None) -> int | None:
    """Return the user id for a valid session token, else None."""
    if not token:
        return None
    user_id, _, rest = token.partition(":")
    issued_at, _, signature = rest.partition(":")
    if not user_id.isdigit() or not issued_at.isdigit() or not signature:
        return None
    expected = hmac.new(_secret(), f"{user_id}:{issued_at}".encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, signature):
        return None
    if (time.time() - int(issued_at)) >= SESSION_MAX_AGE:
        return None
    return int(user_id)


def request_user_id(request: Request) -> int | None:
    return verify_token(request.cookies.get(COOKIE_NAME))


def set_session_cookie(response, token: str) -> None:
    from app.config import get_settings

    response.set_cookie(
        COOKIE_NAME,
        token,
        max_age=SESSION_MAX_AGE,
        httponly=True,
        samesite="lax",
        # Secure only when the public URL is https; on plain-HTTP self-hosting a
        # Secure cookie would silently never be stored.
        secure=get_settings().cookie_secure,
    )


def clear_session_cookie(response) -> None:
    response.delete_cookie(COOKIE_NAME, httponly=True, samesite="lax")


def new_csrf_token() -> str:
    return secrets.token_urlsafe(16)
