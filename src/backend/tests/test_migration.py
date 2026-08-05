"""Schema upgrade for pre-multi-user databases."""

import importlib
import sqlite3

import pytest


@pytest.fixture
def legacy_db(tmp_path, monkeypatch: pytest.MonkeyPatch):
    """Point the app at a fresh DATA_DIR pre-seeded with the old single-user schema."""
    data = tmp_path / "data"
    data.mkdir()
    conn = sqlite3.connect(data / "library.db")
    conn.executescript(
        """
        CREATE TABLE documents (
            id INTEGER PRIMARY KEY,
            title VARCHAR(512) NOT NULL,
            filename VARCHAR(512) NOT NULL,
            stored_name VARCHAR(128) NOT NULL,
            file_size INTEGER DEFAULT 0,
            sha256 VARCHAR(64) NOT NULL,
            page_count INTEGER DEFAULT 0,
            author VARCHAR(512),
            parse_status VARCHAR(16) DEFAULT 'pending',
            parse_error TEXT,
            translate_status VARCHAR(16) DEFAULT 'none',
            translated_blocks INTEGER DEFAULT 0,
            translate_error TEXT,
            translate_engine VARCHAR(32),
            target_lang VARCHAR(16),
            last_read_page INTEGER DEFAULT 1,
            last_opened_at DATETIME,
            created_at DATETIME,
            updated_at DATETIME
        );
        CREATE TABLE vocabulary (
            id INTEGER PRIMARY KEY,
            word VARCHAR(128) NOT NULL,
            lemma VARCHAR(128),
            translation TEXT NOT NULL,
            phonetic VARCHAR(128),
            definitions TEXT NOT NULL,
            context TEXT NOT NULL,
            note TEXT NOT NULL,
            document_id INTEGER,
            document_title VARCHAR(512),
            page INTEGER,
            review_count INTEGER DEFAULT 0,
            familiarity INTEGER DEFAULT 0,
            last_reviewed_at DATETIME,
            created_at DATETIME,
            updated_at DATETIME
        );
        """
    )
    conn.execute(
        "INSERT INTO documents (title, filename, stored_name, sha256) "
        "VALUES ('legacy doc', 'f.pdf', 'f.pdf', 'abc')"
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("DATA_DIR", str(data))
    from app import config

    config.get_settings.cache_clear()

    from app import db as db_module

    importlib.reload(db_module)
    return db_module, data


async def test_legacy_rows_are_reparented_to_legacy_user(legacy_db):
    db_module, data = legacy_db
    await db_module.init_db()

    async with db_module.SessionLocal() as session:
        result = await session.execute(
            db_module.text("SELECT username FROM users WHERE username = 'legacy'")
        )
        assert result.scalar_one_or_none() == "legacy"

        doc = await session.execute(
            db_module.text("SELECT user_id FROM documents WHERE title = 'legacy doc'")
        )
        user_id = doc.scalar_one()
        owner = await session.execute(
            db_module.text("SELECT username FROM users WHERE id = :uid"),
            {"uid": user_id},
        )
        assert owner.scalar_one() == "legacy"


async def test_fresh_database_gets_no_legacy_user(legacy_db):
    """The migration only kicks in for databases that already had documents."""
    import os

    db_module, data = legacy_db
    os.remove(data / "library.db")  # pretend this is a brand-new install
    await db_module.init_db()

    async with db_module.SessionLocal() as session:
        users = await session.execute(db_module.text("SELECT COUNT(*) FROM users"))
        assert users.scalar_one() == 0  # no legacy user is created
