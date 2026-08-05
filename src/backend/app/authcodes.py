"""Email verification codes and password-reset tokens.

Codes/tokens are stored hashed (SHA-256) so a leaked database dump cannot be
replayed. Each record is single-use and expires after 10 minutes.
"""

from __future__ import annotations

import hashlib
import secrets
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import EmailCode, PasswordReset

CODE_TTL = timedelta(minutes=10)
RESET_TTL = timedelta(minutes=30)


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def new_code() -> str:
    """A 6-digit numeric code, easy to read aloud and type."""
    return f"{secrets.randbelow(1_000_000):06d}"


async def issue_code(session: AsyncSession, email: str, purpose: str) -> str:
    """Store a fresh code for an email+purpose, invalidating any previous one."""
    await session.execute(delete(EmailCode).where(EmailCode.email == email))
    code = new_code()
    session.add(
        EmailCode(
            email=email,
            purpose=purpose,
            code_hash=_hash(code),
            expires_at=datetime.now(UTC) + CODE_TTL,
        )
    )
    await session.commit()
    return code


async def verify_code(session: AsyncSession, email: str, purpose: str, code: str) -> bool:
    row = await session.scalar(
        select(EmailCode).where(
            EmailCode.email == email,
            EmailCode.purpose == purpose,
            EmailCode.expires_at > datetime.now(UTC),
        )
    )
    if row is None:
        return False
    ok = secrets.compare_digest(row.code_hash, _hash(code))
    if ok:
        await session.execute(delete(EmailCode).where(EmailCode.id == row.id))
        await session.commit()
    return ok


async def issue_reset(session: AsyncSession, user_id: int) -> str:
    token = secrets.token_urlsafe(32)
    await session.execute(delete(PasswordReset).where(PasswordReset.user_id == user_id))
    session.add(
        PasswordReset(
            user_id=user_id,
            token_hash=_hash(token),
            expires_at=datetime.now(UTC) + RESET_TTL,
        )
    )
    await session.commit()
    return token


async def consume_reset(session: AsyncSession, token: str) -> int | None:
    """Return the user_id for a valid, unused reset token, else None."""
    row = await session.scalar(
        select(PasswordReset).where(
            PasswordReset.token_hash == _hash(token),
            PasswordReset.expires_at > datetime.now(UTC),
        )
    )
    if row is None:
        return None
    await session.delete(row)
    await session.commit()
    return row.user_id
