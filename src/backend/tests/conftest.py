"""Shared fixtures: synthetic PDFs and an isolated app instance per test."""

from collections.abc import AsyncIterator
from pathlib import Path

import fitz
import httpx
import pytest


def _build_two_column_paper(path: Path) -> None:
    """A paper-like page: full-width title, two columns, caption, references.

    Deliberately includes a word split by a hyphen across two PyMuPDF blocks
    ("transduc-" / "tion") and a page-number artefact in the bottom margin.
    """
    doc = fitz.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((60, 40), "Attention Is All You Need", fontsize=18)
    page.insert_text((60, 60), "Ashish Vaswani, Noam Shazeer", fontsize=9)
    page.insert_text((60, 100), "1  Introduction", fontsize=13)
    page.insert_text(
        (60, 130),
        "Recurrent neural networks, long short-term memory and\n"
        "gated recurrent neural networks in particular, have\n"
        "been firmly established as state of the art in transduc-",
        fontsize=10,
    )
    page.insert_text((60, 200), "tion problems such as language modeling.", fontsize=10)
    page.insert_text((60, 240), "Figure 1: The Transformer architecture.", fontsize=9)
    page.insert_text(
        (60, 300),
        "Sequential computation remains a\nfundamental constraint here.",
        fontsize=10,
    )
    page.insert_text(
        (320, 130),
        "Attention mechanisms have become an\n"
        "integral part of compelling sequence\n"
        "modeling in all but a few cases.",
        fontsize=10,
    )
    page.insert_text((320, 200), "2  Background", fontsize=13)
    page.insert_text(
        (320, 230),
        "The goal of reducing sequential\ncomputation forms the basis of ByteNet.",
        fontsize=10,
    )
    page.insert_text((60, 700), "References", fontsize=13)
    page.insert_text((60, 720), "[1] Bahdanau et al. Neural machine translation. 2014.", fontsize=9)
    page.insert_text((60, 735), "[2] Cho, K. Learning phrase representations. 2014.", fontsize=9)
    page.insert_text((290, 820), "3", fontsize=9)
    doc.set_metadata({"title": "Attention Is All You Need", "author": "Vaswani et al."})
    doc.save(str(path))
    doc.close()


def _build_simple_doc(path: Path, pages: int = 2) -> None:
    doc = fitz.open()
    for n in range(pages):
        page = doc.new_page(width=595, height=842)
        page.insert_text((72, 90), f"Chapter {n + 1}", fontsize=16)
        page.insert_text(
            (72, 130),
            f"This is the body text of page {n + 1}. It describes a machine\n"
            "learning method and its evaluation on benchmark datasets.",
            fontsize=11,
        )
    doc.save(str(path))
    doc.close()


@pytest.fixture(scope="session")
def two_column_pdf(tmp_path_factory: pytest.TempPathFactory) -> Path:
    path = tmp_path_factory.mktemp("pdfs") / "paper.pdf"
    _build_two_column_paper(path)
    return path


@pytest.fixture(scope="session")
def simple_pdf(tmp_path_factory: pytest.TempPathFactory) -> Path:
    path = tmp_path_factory.mktemp("pdfs") / "simple.pdf"
    _build_simple_doc(path)
    return path


@pytest.fixture(scope="session")
def encrypted_pdf(tmp_path_factory: pytest.TempPathFactory) -> Path:
    path = tmp_path_factory.mktemp("pdfs") / "locked.pdf"
    doc = fitz.open()
    doc.new_page().insert_text((72, 72), "secret")
    doc.save(str(path), encryption=fitz.PDF_ENCRYPT_AES_256, user_pw="u", owner_pw="o")
    doc.close()
    return path


@pytest.fixture
def pdf_bytes(simple_pdf: Path) -> bytes:
    return simple_pdf.read_bytes()


@pytest.fixture
async def app_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Rebuild the app against a throwaway data directory.

    Settings, the DB engine and the session secret are all module-level
    singletons, so each test reimports them to get full isolation.
    """
    import importlib

    monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CORS_ORIGINS", "*")
    monkeypatch.setenv("AI_API_KEY", "")

    from app import config

    config.get_settings.cache_clear()

    from app import db as db_module
    from app import user_config

    importlib.reload(db_module)
    user_config._current.set(None)

    from app import models  # noqa: F401 — ensure metadata is registered
    from app.services import library, translator

    importlib.reload(library)
    importlib.reload(translator)

    from app import main as main_module

    importlib.reload(main_module)
    from app.api import documents as documents_module
    from app.api import translate as translate_module

    importlib.reload(documents_module)
    importlib.reload(translate_module)
    importlib.reload(main_module)

    yield main_module.create_app()

    config.get_settings.cache_clear()
    user_config._current.set(None)


async def fetch_challenge(client: httpx.AsyncClient) -> dict:
    """Get a fresh human-check and the correct answer, for tests.

    The API never returns the answer, but tests may read the expression and
    solve it — exactly what a script must do to call the gated endpoints.
    """
    challenge = (await client.get("/api/auth/captcha")).json()
    a, b = (int(part.strip()) for part in challenge["expression"].split("+"))
    return {"challenge_id": challenge["challenge_id"], "answer": str(a + b)}


async def register_with_captcha(
    client: httpx.AsyncClient, username: str = "u1", password: str = "secret123"
) -> httpx.Response:
    """Register a user, solving the required arithmetic human-check."""
    solution = await fetch_challenge(client)
    return await client.post(
        "/api/auth/register",
        json={
            "username": username,
            "password": password,
            "challenge_id": solution["challenge_id"],
            "answer": solution["answer"],
        },
    )


@pytest.fixture
async def api(app_env) -> AsyncIterator[httpx.AsyncClient]:
    """An HTTP client wired to the app, logged in as a test user."""
    from asgi_lifespan import LifespanManager

    async with LifespanManager(app_env) as manager:
        transport = httpx.ASGITransport(app=manager.app)
        # A dotted host so httpx stores session cookies under the same origin.
        async with httpx.AsyncClient(transport=transport, base_url="http://test.local") as client:
            response = await register_with_captcha(client, "tester")
            assert response.status_code == 201, response.text
            yield client
