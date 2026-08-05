"""Async SQLAlchemy engine, session factory and schema bootstrap."""

import secrets
from collections.abc import AsyncIterator
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import get_settings
from app.models import Base

_settings = get_settings()
_settings.ensure_dirs()

engine = create_async_engine(_settings.database_url, echo=False, future=True)
SessionLocal = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)


def get_secret(data_dir: Path) -> bytes:
    """Return the session-signing secret, generating and persisting one on first use."""
    secret = get_settings().auth_secret
    if secret:
        return secret.encode()
    key_file = data_dir / "secret.key"
    if not key_file.exists():
        key_file.write_text(secrets.token_hex(32), encoding="utf-8")
    return key_file.read_text(encoding="utf-8").strip().encode()


async def _columns(conn, table: str) -> set[str]:
    rows = await conn.execute(text(f"PRAGMA table_info({table})"))
    return {row[1] for row in rows}


async def _migrate_legacy(conn) -> None:
    """Upgrade a pre-multi-user database in place.

    Before users existed, `documents`/`vocabulary` had no `user_id`. Existing
    rows are re-parented to a `legacy` account so they remain visible after the
    upgrade; fresh databases skip this entirely (create_all builds the model).
    """
    tables = {
        row[0]
        for row in await conn.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))
    }
    if "documents" not in tables:
        return  # fresh DB
    if "user_id" in await _columns(conn, "documents"):
        return  # already multi-user

    from app import auth  # lazy to avoid a circular import at module load

    # Mirrors the User model schema so create_all agrees on the column types.
    await conn.execute(
        text(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY,
                username VARCHAR(64) NOT NULL UNIQUE,
                password_hash VARCHAR(128) NOT NULL,
                default_engine VARCHAR(32) DEFAULT 'google',
                default_target_lang VARCHAR(16) DEFAULT 'zh-CN',
                ai_base_url VARCHAR(512) DEFAULT '',
                ai_api_key VARCHAR(512) DEFAULT '',
                ai_model VARCHAR(128) DEFAULT 'gpt-4o-mini',
                ai_translate_model VARCHAR(128) DEFAULT '',
                ai_extra_headers TEXT DEFAULT '',
                ai_auth_scheme VARCHAR(16) DEFAULT 'bearer',
                created_at DATETIME,
                updated_at DATETIME
            )
            """
        )
    )
    # Unreachable via the UI; its only job is to keep pre-upgrade data around.
    await conn.execute(
        text("INSERT OR IGNORE INTO users (username, password_hash) VALUES ('legacy', :h)"),
        {"h": auth.hash_password(secrets.token_hex(16))},
    )
    user_id = (
        await conn.execute(text("SELECT id FROM users WHERE username = 'legacy'"))
    ).scalar_one()

    for table in ("documents", "vocabulary"):
        await conn.execute(text(f"ALTER TABLE {table} ADD COLUMN user_id INTEGER"))
        await conn.execute(text(f"UPDATE {table} SET user_id = :uid"), {"uid": user_id})
        await conn.execute(text(f"CREATE INDEX ix_{table}_user_id ON {table}(user_id)"))

    await conn.execute(text("CREATE UNIQUE INDEX uq_vocab_user_word ON vocabulary(user_id, word)"))
    await conn.execute(text("CREATE INDEX ix_documents_user_sha ON documents(user_id, sha256)"))


async def init_db() -> None:
    """Create tables on first run. Enable WAL so reads never block the writer."""
    async with engine.begin() as conn:
        await conn.exec_driver_sql("PRAGMA journal_mode=WAL")
        await conn.exec_driver_sql("PRAGMA foreign_keys=ON")
        await _migrate_legacy(conn)
        await conn.run_sync(Base.metadata.create_all)


async def get_session() -> AsyncIterator[AsyncSession]:
    """FastAPI dependency yielding a request-scoped session."""
    async with SessionLocal() as session:
        yield session
