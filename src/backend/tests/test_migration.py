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


@pytest.fixture
def migrated_db_with_unique(tmp_path, monkeypatch: pytest.MonkeyPatch):
    """A DB already migrated to multi-user, but documents still has
    UNIQUE(stored_name) — the pre-fix layout that blocks shared files."""
    data = tmp_path / "data"
    data.mkdir()
    conn = sqlite3.connect(data / "library.db")
    conn.executescript(
        """
        CREATE TABLE users (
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
        );
        CREATE TABLE documents (
            id INTEGER NOT NULL,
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
            updated_at DATETIME,
            user_id INTEGER NOT NULL,
            PRIMARY KEY (id),
            UNIQUE (stored_name)
        );
        """
    )
    conn.execute("INSERT INTO users (username, password_hash) VALUES ('u1', 'x'), ('u2', 'x')")
    # One user owns a content-addressed file.
    conn.execute(
        "INSERT INTO documents (user_id, title, filename, stored_name, sha256, "
        "file_size, page_count, created_at, updated_at) "
        "VALUES (1, 'a', 'a.pdf', 'hash.pdf', 'h', 1, 1, "
        "CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("DATA_DIR", str(data))
    from app import config

    config.get_settings.cache_clear()

    from app import db as db_module

    importlib.reload(db_module)
    return db_module


async def test_annotation_rects_column_is_backfilled(tmp_path, monkeypatch: pytest.MonkeyPatch):
    """Annotations saved before per-line rects existed keep working (rects = [])."""
    data = tmp_path / "data"
    data.mkdir()
    conn = sqlite3.connect(data / "library.db")
    conn.execute(
        "CREATE TABLE document_annotations (id INTEGER PRIMARY KEY, user_id INTEGER, "
        "document_id INTEGER, page INTEGER, kind VARCHAR(16), color VARCHAR(16), "
        "x0 FLOAT, y0 FLOAT, x1 FLOAT, y1 FLOAT, text TEXT, note TEXT, "
        "created_at DATETIME, updated_at DATETIME)"
    )
    conn.execute("INSERT INTO document_annotations (id, page) VALUES (1, 1)")
    conn.commit()
    conn.close()
    monkeypatch.setenv("DATA_DIR", str(data))
    from app import config

    config.get_settings.cache_clear()
    from app import db as db_module

    importlib.reload(db_module)
    await db_module.init_db()

    async with db_module.SessionLocal() as session:
        stmt = db_module.text("SELECT rects FROM document_annotations WHERE id = 1")
        assert (await session.execute(stmt)).scalar_one() == "[]"


async def test_stored_name_unique_is_dropped_for_shared_files(migrated_db_with_unique):
    """After the migration, a second user may reference the same hash-named PDF."""
    db_module = migrated_db_with_unique
    await db_module.init_db()

    from app.models import Document

    async with db_module.SessionLocal() as session:
        # A different user importing the same file must not hit a UNIQUE clash.
        session.add(
            Document(
                user_id=2,
                title="b",
                filename="b.pdf",
                stored_name="hash.pdf",
                sha256="h",
            )
        )
        await session.commit()
        docs = await session.execute(db_module.text("SELECT COUNT(*) FROM documents"))
        assert docs.scalar_one() == 2  # both rows survive the rebuild

    # The rebuilt table must no longer enforce global uniqueness on stored_name.
    stmt = db_module.text(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='documents'"
        " AND sql LIKE '%UNIQUE (stored_name)%'"
    )
    async with db_module.SessionLocal() as session:
        assert (await session.execute(stmt)).scalar_one() == 0
