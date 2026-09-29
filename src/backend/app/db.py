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
# `PRAGMA foreign_keys=ON` is per-connection in SQLite. Set it on every checkout
# so ON DELETE SET NULL / CASCADE actually fire (otherwise foreign keys are
# inert and referential integrity silently breaks).
from sqlalchemy import event  # noqa: E402 — kept local to avoid a top-level churn


@event.listens_for(engine.sync_engine, "connect")
def _enable_sqlite_fk(dbapi_connection, _):
    cursor = dbapi_connection.cursor()
    try:
        cursor.execute("PRAGMA foreign_keys=ON")
    finally:
        cursor.close()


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


async def _table_sql(conn, name: str) -> str | None:
    stmt = text("SELECT sql FROM sqlite_master WHERE type='table' AND name=:n")
    return (await conn.execute(stmt, {"n": name})).scalar()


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

    from app.auth import session as auth  # lazy to avoid a circular import at module load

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


async def _drop_stored_name_unique(conn) -> None:
    """Re-parenting kept the old UNIQUE(stored_name) on `documents`.

    Files are content-addressed and intentionally shared across users, so the
    stored filename may repeat once a second user uploads the same PDF. The
    column must be a plain index, not unique. SQLite cannot drop a table-level
    UNIQUE constraint, so the table is rebuilt column-for-column.
    """
    tables = {
        row[0]
        for row in await conn.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))
    }
    if "documents" not in tables or "users" not in tables:
        return
    sql = await _table_sql(conn, "documents")
    if sql is None or "UNIQUE (STORED_NAME)" not in sql.upper():
        return

    # Rebuild using the ORM definition (stored_name is a plain index there), so
    # the new table keeps the correct PK and indexes but drops the stale UNIQUE.
    # The UNIQUE(stored_name) autoindex cannot be dropped directly; renaming the
    # whole table and dropping it carries the autoindex away with it.
    from sqlalchemy.dialects import sqlite as sqlite_dialect
    from sqlalchemy.schema import CreateIndex, CreateTable

    dialect = sqlite_dialect.dialect()
    doc_table = Base.metadata.tables["documents"]

    create_sql = str(CreateTable(doc_table).compile(dialect=dialect))
    # Match columns by name, not position, in case the ORM reordered columns;
    # backfill timestamp columns that may have been NULL in the old schema.
    column_list = ", ".join(c.name for c in doc_table.columns)
    select_list = ", ".join(
        f"COALESCE({c.name}, CURRENT_TIMESTAMP)"
        if c.name in ("created_at", "updated_at")
        else c.name
        for c in doc_table.columns
    )
    await conn.execute(text("ALTER TABLE documents RENAME TO documents_old"))
    await conn.execute(text(create_sql))
    await conn.execute(
        text(f"INSERT INTO documents ({column_list}) SELECT {select_list} FROM documents_old")
    )
    await conn.execute(text("DROP TABLE documents_old"))
    for index in doc_table.indexes:
        index_sql = str(CreateIndex(index).compile(dialect=dialect))
        await conn.execute(text(index_sql))


async def _add_users_columns(conn) -> None:
    """Backfill the `users` table with `role`/`is_active` (added later).

    Existing rows predate these columns; SQLite's ALTER TABLE can only add one
    column at a time and has no NOT NULL without a server-side default, so each
    is added as nullable then normalized via the ORM defaults on next write.
    """
    tables = {
        row[0]
        for row in await conn.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))
    }
    if "users" not in tables:
        return  # fresh DB: create_all builds the full schema below.
    cols = await _columns(conn, "users")
    if "role" not in cols:
        await conn.execute(text("ALTER TABLE users ADD COLUMN role VARCHAR(16) DEFAULT 'user'"))
    if "is_active" not in cols:
        await conn.execute(text("ALTER TABLE users ADD COLUMN is_active BOOLEAN DEFAULT 1"))
    if "email" not in cols:
        await conn.execute(text("ALTER TABLE users ADD COLUMN email VARCHAR(255) DEFAULT ''"))
    if "email_verified" not in cols:
        await conn.execute(text("ALTER TABLE users ADD COLUMN email_verified BOOLEAN DEFAULT 0"))
    if "allow_global_ai" not in cols:
        await conn.execute(text("ALTER TABLE users ADD COLUMN allow_global_ai BOOLEAN DEFAULT 0"))
    if "use_global_ai" not in cols:
        await conn.execute(text("ALTER TABLE users ADD COLUMN use_global_ai BOOLEAN DEFAULT 0"))
    # System accounts created by the legacy migration may have NULL timestamps.
    await conn.execute(
        text(
            "UPDATE users SET created_at = COALESCE(created_at, CURRENT_TIMESTAMP), "
            "updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP) "
            "WHERE created_at IS NULL OR updated_at IS NULL"
        )
    )


async def _add_chat_reasoning_column(conn) -> None:
    """Backfill `chat_messages.reasoning` (added after launch).

    Keeps a reasoning model's chain-of-thought separate from the answer, so the
    frontend can re-render a collapsed thinking block after a history reload
    instead of losing it when the message is persisted.
    """
    tables = {
        row[0]
        for row in await conn.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))
    }
    if "chat_messages" not in tables:
        return  # fresh DB: create_all builds the full schema below.
    cols = await _columns(conn, "chat_messages")
    if "reasoning" not in cols:
        await conn.execute(text("ALTER TABLE chat_messages ADD COLUMN reasoning TEXT DEFAULT ''"))
    if "image" not in cols:
        # Persisted image attached to a user turn (base64 data URL), so the
        # question bubble keeps showing the picture after a history reload.
        await conn.execute(text("ALTER TABLE chat_messages ADD COLUMN image TEXT DEFAULT ''"))


async def _add_annotation_rects_column(conn) -> None:
    """Backfill `document_annotations.rects` (per-line highlight boxes)."""
    cols = await _columns(conn, "document_annotations")
    if cols and "rects" not in cols:
        await conn.execute(
            text("ALTER TABLE document_annotations ADD COLUMN rects TEXT DEFAULT '[]'")
        )


async def init_db() -> None:
    """Create tables on first run. Enable WAL so reads never block the writer."""
    async with engine.begin() as conn:
        await conn.exec_driver_sql("PRAGMA journal_mode=WAL")
        await conn.exec_driver_sql("PRAGMA foreign_keys=ON")
        await _migrate_legacy(conn)
        await _drop_stored_name_unique(conn)
        await _add_users_columns(conn)
        await _add_chat_reasoning_column(conn)
        await _add_annotation_rects_column(conn)
        await conn.run_sync(Base.metadata.create_all)


async def enforce_env_admin() -> None:
    """The .env-configured account is the only admin.

    Admin rights granted any other way (an older ADMIN_USERNAME that has since
    changed, a promotion through the admin panel) are revoked here on every
    boot, so the env file stays the single source of truth for who is admin.
    """
    import logging

    from sqlalchemy import update

    from app.models import User

    logger = logging.getLogger(__name__)
    settings = get_settings()
    username = settings.admin_username.strip()
    if not username or not settings.admin_password:
        return
    async with SessionLocal() as session:
        result = await session.execute(
            update(User).where(User.role == "admin", User.username != username).values(role="user")
        )
        if result.rowcount:
            logger.info("已将 %d 个非 .env 配置的管理员降级为普通用户", result.rowcount)
        await session.commit()


async def get_session() -> AsyncIterator[AsyncSession]:
    """FastAPI dependency yielding a request-scoped session."""
    async with SessionLocal() as session:
        yield session
