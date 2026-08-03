"""Full-text and selection translation tests.

Engine network calls are mocked; what is under test is the orchestration —
alignment, resumability, caching and progress reporting.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import httpx
import pytest
import respx

GOOGLE_URL = "https://translate.google.com/translate_a/single"


def _google_echo(prefix: str = "【译】") -> callable:
    """Mock Google, echoing a marked-up version of the requested text."""

    def handler(request: httpx.Request) -> httpx.Response:
        source = request.url.params["q"]
        return httpx.Response(
            200, json=[[[f"{prefix}{source}", source, None, None, 3]], None, "en"]
        )

    return handler


async def _ready_document(api: httpx.AsyncClient, content: bytes) -> dict:
    created = (
        await api.post("/api/documents", files={"file": ("paper.pdf", content, "application/pdf")})
    ).json()
    deadline = asyncio.get_running_loop().time() + 15
    while asyncio.get_running_loop().time() < deadline:
        body = (await api.get(f"/api/documents/{created['id']}")).json()
        if body["parse_status"] == "ready":
            return body
        if body["parse_status"] == "failed":
            raise AssertionError(body["parse_error"])
        await asyncio.sleep(0.05)
    raise AssertionError("解析超时")


async def _wait_job(api: httpx.AsyncClient, document_id: int, timeout: float = 25.0) -> dict:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        body = (await api.get(f"/api/documents/{document_id}/translate")).json()
        if body["status"] in ("done", "failed"):
            return body
        await asyncio.sleep(0.05)
    raise AssertionError("翻译任务超时")


# --- selection translation -------------------------------------------------


@respx.mock
async def test_selection_translation(api: httpx.AsyncClient):
    respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    response = await api.post("/api/translate", json={"text": "attention mechanism"})
    assert response.status_code == 200
    body = response.json()
    assert body["translated_text"] == "【译】attention mechanism"
    assert body["engine"] == "google"
    assert body["target_lang"] == "zh-CN"
    assert body["cached"] is False


@respx.mock
async def test_selection_translation_is_cached(api: httpx.AsyncClient):
    route = respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    first = await api.post("/api/translate", json={"text": "transformer"})
    second = await api.post("/api/translate", json={"text": "transformer"})
    assert first.json()["translated_text"] == second.json()["translated_text"]
    assert second.json()["cached"] is True
    assert route.call_count == 1  # the cache must prevent a second network call


@respx.mock
async def test_cache_is_keyed_per_target_language(api: httpx.AsyncClient):
    route = respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    await api.post("/api/translate", json={"text": "word", "target_lang": "zh-CN"})
    await api.post("/api/translate", json={"text": "word", "target_lang": "ja"})
    assert route.call_count == 2


@respx.mock
async def test_selection_translation_reports_engine_failure(api: httpx.AsyncClient):
    respx.get(GOOGLE_URL).mock(return_value=httpx.Response(503))
    response = await api.post("/api/translate", json={"text": "hello"})
    assert response.status_code == 502
    assert "Google" in response.json()["detail"]


async def test_unknown_engine_is_rejected(api: httpx.AsyncClient):
    response = await api.post("/api/translate", json={"text": "hi", "engine": "nope"})
    assert response.status_code == 502
    assert "未知的翻译引擎" in response.json()["detail"]


@pytest.mark.parametrize("text", ["", " " * 3])
async def test_blank_selection_is_rejected(api: httpx.AsyncClient, text: str):
    response = await api.post("/api/translate", json={"text": text})
    assert response.status_code in (422, 502)


# --- document translation --------------------------------------------------


@respx.mock
async def test_document_translation_aligns_every_paragraph(
    api: httpx.AsyncClient, two_column_pdf: Path
):
    respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    document = await _ready_document(api, two_column_pdf.read_bytes())

    start = await api.post(f"/api/documents/{document['id']}/translate", json={})
    assert start.status_code == 200
    assert start.json()["status"] in ("queued", "running", "done")

    job = await _wait_job(api, document["id"])
    assert job["status"] == "done", job
    assert job["translated_blocks"] > 0

    blocks = (await api.get(f"/api/documents/{document['id']}/blocks")).json()["blocks"]
    prose = [b for b in blocks if b["kind"] in ("paragraph", "heading", "caption")]
    assert prose, "应有正文段落"
    for block in prose:
        # Each translation must correspond to its own source text, not a neighbour's.
        assert block["translation"] == f"【译】{block['text']}"


@respx.mock
async def test_reference_blocks_are_skipped(api: httpx.AsyncClient, two_column_pdf: Path):
    """Bibliographies are long and not worth spending quota on."""
    respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    document = await _ready_document(api, two_column_pdf.read_bytes())
    await api.post(f"/api/documents/{document['id']}/translate", json={})
    await _wait_job(api, document["id"])

    blocks = (await api.get(f"/api/documents/{document['id']}/blocks")).json()["blocks"]
    references = [b for b in blocks if b["kind"] == "reference"]
    assert references, "测试样本应包含参考文献"
    assert all(b["translation"] is None for b in references)


@respx.mock
async def test_rerunning_a_job_skips_already_translated_blocks(
    api: httpx.AsyncClient, pdf_bytes: bytes
):
    route = respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    document = await _ready_document(api, pdf_bytes)

    await api.post(f"/api/documents/{document['id']}/translate", json={})
    await _wait_job(api, document["id"])
    first_pass = route.call_count
    assert first_pass > 0

    await api.post(f"/api/documents/{document['id']}/translate", json={})
    await _wait_job(api, document["id"])
    assert route.call_count == first_pass  # nothing left to do — resumable


@respx.mock
async def test_force_retranslates_and_overwrites(api: httpx.AsyncClient, pdf_bytes: bytes):
    route = respx.get(GOOGLE_URL).mock(side_effect=_google_echo("【一】"))
    document = await _ready_document(api, pdf_bytes)
    await api.post(f"/api/documents/{document['id']}/translate", json={})
    await _wait_job(api, document["id"])
    calls_before = route.call_count

    respx.get(GOOGLE_URL).mock(side_effect=_google_echo("【二】"))
    await api.post(f"/api/documents/{document['id']}/translate", json={"force": True})
    await _wait_job(api, document["id"])

    blocks = (await api.get(f"/api/documents/{document['id']}/blocks")).json()["blocks"]
    translated = [b["translation"] for b in blocks if b["translation"]]
    assert translated and all(t.startswith("【二】") for t in translated)
    assert route.call_count > calls_before


@respx.mock
async def test_engine_failure_is_recorded_on_the_job(api: httpx.AsyncClient, pdf_bytes: bytes):
    respx.get(GOOGLE_URL).mock(return_value=httpx.Response(500))
    document = await _ready_document(api, pdf_bytes)
    await api.post(f"/api/documents/{document['id']}/translate", json={})

    job = await _wait_job(api, document["id"])
    assert job["status"] == "failed"
    assert job["error"]


@respx.mock
async def test_translation_of_unparsed_document_is_refused(
    api: httpx.AsyncClient, encrypted_pdf: Path
):
    respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    created = (
        await api.post(
            "/api/documents",
            files={"file": ("locked.pdf", encrypted_pdf.read_bytes(), "application/pdf")},
        )
    ).json()
    deadline = asyncio.get_running_loop().time() + 10
    while asyncio.get_running_loop().time() < deadline:
        if (await api.get(f"/api/documents/{created['id']}")).json()["parse_status"] == "failed":
            break
        await asyncio.sleep(0.05)

    response = await api.post(f"/api/documents/{created['id']}/translate", json={})
    assert response.status_code == 400
    assert "尚未解析" in response.json()["detail"]


@respx.mock
async def test_job_progress_counts_up_to_the_block_total(api: httpx.AsyncClient, pdf_bytes: bytes):
    respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    document = await _ready_document(api, pdf_bytes)
    await api.post(f"/api/documents/{document['id']}/translate", json={})
    job = await _wait_job(api, document["id"])
    assert 0 < job["translated_blocks"] <= job["block_total"]
    assert job["engine"] == "google"


@respx.mock
async def test_blocks_endpoint_scopes_translations_to_the_requested_engine(
    api: httpx.AsyncClient, pdf_bytes: bytes
):
    """Translations from one engine must not surface when another is selected."""
    respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    document = await _ready_document(api, pdf_bytes)
    await api.post(f"/api/documents/{document['id']}/translate", json={})
    await _wait_job(api, document["id"])

    as_google = (
        await api.get(f"/api/documents/{document['id']}/blocks", params={"engine": "google"})
    ).json()["blocks"]
    as_bing = (
        await api.get(f"/api/documents/{document['id']}/blocks", params={"engine": "bing"})
    ).json()["blocks"]
    assert any(b["translation"] for b in as_google)
    assert all(b["translation"] is None for b in as_bing)


async def test_translation_status_of_untouched_document(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _ready_document(api, pdf_bytes)
    body = (await api.get(f"/api/documents/{document['id']}/translate")).json()
    assert body["status"] == "none"
    assert body["translated_blocks"] == 0
    assert body["block_total"] > 0


# --- engines & settings ----------------------------------------------------


async def test_engine_listing_reports_availability(api: httpx.AsyncClient):
    with respx.mock:
        respx.get("https://www.bing.com/translator").mock(return_value=httpx.Response(500))
        engines = (await api.get("/api/engines")).json()

    by_name = {e["name"]: e for e in engines}
    assert {"google", "bing", "mymemory", "ai"} <= set(by_name)
    assert by_name["ai"]["available"] is False  # no key configured in tests
    assert by_name["ai"]["kind"] == "ai"
    assert by_name["bing"]["available"] is False
    assert by_name["bing"]["detail"]


async def test_settings_roundtrip_never_echoes_the_api_key(api: httpx.AsyncClient):
    initial = (await api.get("/api/settings")).json()
    assert initial["ai_key_set"] is False

    response = await api.put(
        "/api/settings",
        json={
            "ai_base_url": "https://integrate.api.nvidia.com/v1",
            "ai_api_key": "secret-key",
            "ai_model": "minimaxai/minimax-m3",
            "default_engine": "ai",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["ai_base_url"] == "https://integrate.api.nvidia.com/v1"
    assert body["ai_model"] == "minimaxai/minimax-m3"
    assert body["default_engine"] == "ai"
    assert body["ai_key_set"] is True
    assert "secret-key" not in response.text


async def test_settings_change_switches_the_default_engine(api: httpx.AsyncClient):
    await api.put("/api/settings", json={"default_engine": "mymemory"})
    with respx.mock:
        route = respx.get("https://api.mymemory.translated.net/get").mock(
            return_value=httpx.Response(
                200, json={"responseStatus": 200, "responseData": {"translatedText": "记忆库译文"}}
            )
        )
        body = (await api.post("/api/translate", json={"text": "hello"})).json()
    assert body["engine"] == "mymemory"
    assert body["translated_text"] == "记忆库译文"
    assert route.call_count == 1
