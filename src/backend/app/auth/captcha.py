"""Arithmetic human-check: issue and verify a single-use challenge.

Stops a script from calling `/request-code` to fire verification emails at
arbitrary addresses. The server stores only a hash of the answer, and requires
the correct answer with the challenge id before an email is sent. A consumed
challenge is deleted (single-use, no replay), and it expires after 5 minutes.
"""

from __future__ import annotations

import hashlib
import secrets
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import HumanChallenge

CHALLENGE_TTL = timedelta(minutes=5)
_MIN = 1
_MAX = 9


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


async def issue_challenge(session: AsyncSession) -> dict[str, object]:
    a = secrets.randbelow(_MAX) + _MIN
    b = secrets.randbelow(_MAX) + _MIN
    row = HumanChallenge(
        answer_hash=_hash(str(a + b)),
        expires_at=datetime.now(UTC) + CHALLENGE_TTL,
    )
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return {"challenge_id": row.id, "expression": f"{a} + {b}"}


async def verify_challenge(session: AsyncSession, challenge_id: int, answer: str) -> bool:
    row = await session.scalar(
        select(HumanChallenge).where(
            HumanChallenge.id == challenge_id,
            HumanChallenge.expires_at > datetime.now(UTC),
        )
    )
    ok = row is not None and secrets.compare_digest(row.answer_hash, _hash(answer.strip()))
    await session.execute(delete(HumanChallenge).where(HumanChallenge.id == challenge_id))
    await session.commit()
    return ok
