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
    """With every free engine down, the requested engine's error is surfaced."""
    respx.get(GOOGLE_URL).mock(return_value=httpx.Response(503))
    respx.get("https://www.bing.com/translator").mock(return_value=httpx.Response(500))
    respx.get("https://api.mymemory.translated.net/get").mock(return_value=httpx.Response(500))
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
    first_job = await _wait_job(api, document["id"])
    calls_before = route.call_count
    total = first_job["block_total"]

    respx.get(GOOGLE_URL).mock(side_effect=_google_echo("【二】"))
    await api.post(f"/api/documents/{document['id']}/translate", json={"force": True})
    second_job = await _wait_job(api, document["id"])

    # A force rerun rewrites the same rows in place; the counter must not
    # double-count the first run.
    assert second_job["translated_blocks"] == total == first_job["translated_blocks"]
    assert second_job["translated_blocks"] <= total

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


# --- engine fallback -------------------------------------------------------

MYMEMORY_URL = "https://api.mymemory.translated.net/get"


def _mymemory(text: str = "备用译文"):
    return httpx.Response(
        200, json={"responseStatus": 200, "responseData": {"translatedText": text}}
    )


@respx.mock
async def test_selection_falls_back_when_primary_engine_fails(api: httpx.AsyncClient):
    """A blocked or throttled engine must not fail the request outright."""
    respx.get(GOOGLE_URL).mock(return_value=httpx.Response(503))
    respx.get("https://www.bing.com/translator").mock(return_value=httpx.Response(500))
    respx.get(MYMEMORY_URL).mock(return_value=_mymemory("注意力机制"))

    response = await api.post("/api/translate", json={"text": "attention"})
    assert response.status_code == 200
    body = response.json()
    assert body["translated_text"] == "注意力机制"
    # The reported engine is the one that actually answered, not the one asked for.
    assert body["engine"] == "mymemory"


@respx.mock
async def test_selection_reports_the_requested_engine_error_when_all_fail(
    api: httpx.AsyncClient,
):
    respx.get(GOOGLE_URL).mock(return_value=httpx.Response(503))
    respx.get("https://www.bing.com/translator").mock(return_value=httpx.Response(500))
    respx.get(MYMEMORY_URL).mock(return_value=httpx.Response(500))

    response = await api.post("/api/translate", json={"text": "attention"})
    assert response.status_code == 502
    # Google was requested, so its message is the actionable one.
    assert "Google" in response.json()["detail"]


@respx.mock
async def test_throttled_primary_is_skipped_on_the_next_request(api: httpx.AsyncClient):
    """After a 429, the fallback must not keep hammering the same throttled IP.

    The first request trips Google's cooldown; the second must go straight to a
    backup instead of hitting Google again, so the shared egress IP is spared.
    """
    google_route = respx.get(GOOGLE_URL).mock(return_value=httpx.Response(429))
    respx.get("https://www.bing.com/translator").mock(return_value=httpx.Response(500))
    mymemory_route = respx.get(MYMEMORY_URL).mock(
        side_effect=[_mymemory("第一次备用"), _mymemory("第二次备用")]
    )

    # First: Google throttles, so we fall back to MyMemory.
    first = await api.post("/api/translate", json={"text": "attention"})
    assert first.status_code == 200
    assert first.json()["engine"] == "mymemory"

    # Second: Google is still cooling down, so it must NOT be called again.
    second = await api.post("/api/translate", json={"text": "another"})
    assert second.status_code == 200
    assert second.json()["engine"] == "mymemory"
    assert google_route.call_count == 1  # only the original throttled attempt
    assert mymemory_route.call_count == 2


@respx.mock
async def test_ai_engine_is_never_an_implicit_fallback(api: httpx.AsyncClient):
    """Falling back to a paid engine without being asked would spend money."""
    await api.put(
        "/api/settings",
        json={"ai_base_url": "https://ai.example.com/v1", "ai_api_key": "k", "ai_model": "m"},
    )
    respx.get(GOOGLE_URL).mock(return_value=httpx.Response(503))
    respx.get("https://www.bing.com/translator").mock(return_value=httpx.Response(500))
    respx.get(MYMEMORY_URL).mock(return_value=httpx.Response(500))
    ai_route = respx.post("https://ai.example.com/v1/chat/completions").mock(
        return_value=httpx.Response(200, json={"choices": [{"message": {"content": "译文"}}]})
    )

    response = await api.post("/api/translate", json={"text": "attention"})
    assert response.status_code == 502
    assert ai_route.call_count == 0


@respx.mock
async def test_ai_engine_does_not_fall_back_to_free_engines(api: httpx.AsyncClient):
    """Choosing AI explicitly means its failure should surface, not be masked."""
    await api.put(
        "/api/settings",
        json={"ai_base_url": "https://ai.example.com/v1", "ai_api_key": "k", "ai_model": "m"},
    )
    respx.post("https://ai.example.com/v1/chat/completions").mock(
        return_value=httpx.Response(401, json={"error": {"message": "bad key"}})
    )
    google_route = respx.get(GOOGLE_URL).mock(side_effect=_google_echo())

    response = await api.post("/api/translate", json={"text": "x", "engine": "ai"})
    assert response.status_code == 502
    assert "鉴权失败" in response.json()["detail"]
    assert google_route.call_count == 0


@respx.mock
async def test_document_fallback_stores_under_the_requested_engine(
    api: httpx.AsyncClient, pdf_bytes: bytes
):
    """Otherwise the reader, which filters by engine, would show empty rows."""
    respx.get(GOOGLE_URL).mock(return_value=httpx.Response(503))
    respx.get("https://www.bing.com/translator").mock(return_value=httpx.Response(500))
    respx.get(MYMEMORY_URL).mock(return_value=_mymemory("备用译文"))

    document = await _ready_document(api, pdf_bytes)
    await api.post(f"/api/documents/{document['id']}/translate", json={"engine": "google"})
    job = await _wait_job(api, document["id"])
    assert job["status"] == "done", job

    blocks = (
        await api.get(f"/api/documents/{document['id']}/blocks", params={"engine": "google"})
    ).json()["blocks"]
    translated = [b for b in blocks if b["translation"]]
    assert translated, "回退产生的译文应可在所选引擎下读取"
    assert all(b["translation"] == "备用译文" for b in translated)


# --- single-paragraph translation ------------------------------------------


@respx.mock
async def test_translate_one_block_only(api: httpx.AsyncClient, pdf_bytes: bytes):
    """Reading one section should not require paying for the whole document."""
    route = respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    document = await _ready_document(api, pdf_bytes)

    blocks = (await api.get(f"/api/documents/{document['id']}/blocks")).json()["blocks"]
    target = next(b for b in blocks if b["kind"] == "paragraph")

    response = await api.post(
        f"/api/documents/{document['id']}/blocks/{target['id']}/translate", json={}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["id"] == target["id"]
    assert body["translation"] == f"【译】{target['text']}"
    assert route.call_count == 1  # exactly one paragraph went to the engine

    # Only that paragraph gained a translation.
    after = (await api.get(f"/api/documents/{document['id']}/blocks")).json()["blocks"]
    translated = [b for b in after if b["translation"]]
    assert [b["id"] for b in translated] == [target["id"]]


@respx.mock
async def test_translate_block_reuses_an_existing_translation(
    api: httpx.AsyncClient, pdf_bytes: bytes
):
    route = respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    document = await _ready_document(api, pdf_bytes)
    blocks = (await api.get(f"/api/documents/{document['id']}/blocks")).json()["blocks"]
    target = next(b for b in blocks if b["kind"] == "paragraph")
    url = f"/api/documents/{document['id']}/blocks/{target['id']}/translate"

    await api.post(url, json={})
    await api.post(url, json={})
    assert route.call_count == 1  # second call served from the stored translation

    forced = await api.post(url, json={"force": True})
    assert forced.status_code == 200
    assert route.call_count == 2


@respx.mock
async def test_block_translation_counts_towards_the_full_job(
    api: httpx.AsyncClient, pdf_bytes: bytes
):
    """Per-paragraph and whole-document translation share one store."""
    route = respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    document = await _ready_document(api, pdf_bytes)
    blocks = (await api.get(f"/api/documents/{document['id']}/blocks")).json()["blocks"]
    target = next(b for b in blocks if b["kind"] == "paragraph")

    await api.post(f"/api/documents/{document['id']}/blocks/{target['id']}/translate", json={})
    calls_after_single = route.call_count

    await api.post(f"/api/documents/{document['id']}/translate", json={})
    job = await _wait_job(api, document["id"])
    assert job["status"] == "done"

    # The already-translated paragraph was skipped by the full run.
    translatable = [b for b in blocks if b["kind"] in ("paragraph", "heading", "caption")]
    assert route.call_count == calls_after_single + len(translatable) - 1


async def test_translate_block_rejects_a_foreign_block(api: httpx.AsyncClient, pdf_bytes: bytes):
    """A block id from another document must not be translatable through this one."""
    first = await _ready_document(api, pdf_bytes)
    blocks = (await api.get(f"/api/documents/{first['id']}/blocks")).json()["blocks"]

    response = await api.post(f"/api/documents/999/blocks/{blocks[0]['id']}/translate", json={})
    assert response.status_code == 404

    missing = await api.post(f"/api/documents/{first['id']}/blocks/999999/translate", json={})
    assert missing.status_code == 404


@respx.mock
async def test_translate_block_refuses_untranslatable_kinds(
    api: httpx.AsyncClient, two_column_pdf: bytes
):
    respx.get(GOOGLE_URL).mock(side_effect=_google_echo())
    document = await _ready_document(api, two_column_pdf.read_bytes())
    blocks = (await api.get(f"/api/documents/{document['id']}/blocks")).json()["blocks"]
    reference = next(b for b in blocks if b["kind"] == "reference")

    response = await api.post(
        f"/api/documents/{document['id']}/blocks/{reference['id']}/translate", json={}
    )
    assert response.status_code == 502
    assert "无需翻译" in response.json()["detail"]
