"""AI assistant API tests: summary caching, streaming answers, history."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest
import respx

AI_URL = "https://ai.example.com/v1/chat/completions"


def _completion(content: str):
    return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})


def _sse_stream(*chunks: str) -> httpx.Response:
    """An OpenAI-style streaming response body."""
    lines = [f"data: {json.dumps({'choices': [{'delta': {'content': c}}]})}\n\n" for c in chunks]
    lines.append("data: [DONE]\n\n")
    return httpx.Response(200, text="".join(lines))


async def _configure_ai(api: httpx.AsyncClient):
    await api.put(
        "/api/settings",
        json={"ai_base_url": "https://ai.example.com/v1", "ai_api_key": "k", "ai_model": "test-m"},
    )


async def _ready_document(api: httpx.AsyncClient, content: bytes) -> dict:
    created = (
        await api.post("/api/documents", files={"file": ("p.pdf", content, "application/pdf")})
    ).json()
    deadline = asyncio.get_running_loop().time() + 15
    while asyncio.get_running_loop().time() < deadline:
        body = (await api.get(f"/api/documents/{created['id']}")).json()
        if body["parse_status"] == "ready":
            return body
        await asyncio.sleep(0.05)
    raise AssertionError("解析超时")


async def _collect_sse(api: httpx.AsyncClient, url: str, payload: dict) -> list[dict]:
    """Read a streaming response into a list of parsed events."""
    events: list[dict] = []
    async with api.stream("POST", url, json=payload) as response:
        assert response.status_code == 200, await response.aread()
        assert response.headers["content-type"].startswith("text/event-stream")
        async for line in response.aiter_lines():
            if not line.startswith("data:"):
                continue
            chunk = line[5:].strip()
            if chunk == "[DONE]":
                break
            events.append(json.loads(chunk))
    return events


# --- summary ---------------------------------------------------------------


@respx.mock
async def test_summary_is_generated_then_cached(api: httpx.AsyncClient, two_column_pdf: Path):
    await _configure_ai(api)
    route = respx.post(AI_URL).mock(return_value=_completion("## 研究问题\n本文提出 Transformer。"))
    document = await _ready_document(api, two_column_pdf.read_bytes())

    first = (await api.get(f"/api/documents/{document['id']}/assistant/summary")).json()
    assert "Transformer" in first["summary"]
    assert first["cached"] is False
    assert first["model"] == "test-m"

    second = (await api.get(f"/api/documents/{document['id']}/assistant/summary")).json()
    assert second["summary"] == first["summary"]
    assert second["cached"] is True
    assert route.call_count == 1  # the cache must prevent a second AI call


@respx.mock
async def test_summary_can_be_regenerated(api: httpx.AsyncClient, pdf_bytes: bytes):
    await _configure_ai(api)
    respx.post(AI_URL).mock(return_value=_completion("第一版摘要"))
    document = await _ready_document(api, pdf_bytes)
    await api.get(f"/api/documents/{document['id']}/assistant/summary")

    respx.post(AI_URL).mock(return_value=_completion("第二版摘要"))
    refreshed = (
        await api.get(f"/api/documents/{document['id']}/assistant/summary", params={"force": True})
    ).json()
    assert refreshed["summary"] == "第二版摘要"
    assert refreshed["cached"] is False


@respx.mock
async def test_summary_prompt_carries_the_document_text(
    api: httpx.AsyncClient, two_column_pdf: Path
):
    await _configure_ai(api)
    route = respx.post(AI_URL).mock(return_value=_completion("摘要"))
    document = await _ready_document(api, two_column_pdf.read_bytes())
    await api.get(f"/api/documents/{document['id']}/assistant/summary")

    body = json.loads(route.calls.last.request.content)
    user_message = body["messages"][-1]["content"]
    assert "Recurrent neural networks" in user_message
    assert document["title"] in user_message


async def test_summary_without_ai_configured_is_refused(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _ready_document(api, pdf_bytes)
    response = await api.get(f"/api/documents/{document['id']}/assistant/summary")
    assert response.status_code == 502
    assert "尚未配置" in response.json()["detail"]


@respx.mock
async def test_summary_reports_upstream_failure(api: httpx.AsyncClient, pdf_bytes: bytes):
    await _configure_ai(api)
    respx.post(AI_URL).mock(return_value=httpx.Response(429, json={"error": {"message": "busy"}}))
    document = await _ready_document(api, pdf_bytes)
    response = await api.get(f"/api/documents/{document['id']}/assistant/summary")
    assert response.status_code == 502
    assert "限流" in response.json()["detail"]


async def test_summary_of_missing_document_is_404(api: httpx.AsyncClient):
    assert (await api.get("/api/documents/999/assistant/summary")).status_code == 404


@respx.mock
async def test_cached_only_summary_never_calls_the_model(api: httpx.AsyncClient, pdf_bytes: bytes):
    """Opening the reader shows any existing summary without spending tokens."""
    await _configure_ai(api)
    route = respx.post(AI_URL).mock(return_value=_completion("摘要内容"))
    document = await _ready_document(api, pdf_bytes)
    url = f"/api/documents/{document['id']}/assistant/summary"

    empty = (await api.get(url, params={"cached_only": True})).json()
    assert empty["summary"] == ""
    assert route.call_count == 0

    await api.get(url)  # generate once
    assert route.call_count == 1

    warm = (await api.get(url, params={"cached_only": True})).json()
    assert warm["summary"] == "摘要内容"
    assert warm["cached"] is True
    assert route.call_count == 1


async def test_cached_only_summary_works_without_ai_configured(
    api: httpx.AsyncClient, pdf_bytes: bytes
):
    """No key configured must not turn the reader's opening fetch into an error."""
    document = await _ready_document(api, pdf_bytes)
    response = await api.get(
        f"/api/documents/{document['id']}/assistant/summary", params={"cached_only": True}
    )
    assert response.status_code == 200
    assert response.json()["summary"] == ""


@respx.mock
async def test_summary_streams_deltas_and_caches(api: httpx.AsyncClient, pdf_bytes: bytes):
    """The streaming summary yields each model chunk as a delta, then caches."""
    await _configure_ai(api)
    respx.post(AI_URL).mock(return_value=_sse_stream("研究问题：", "本文提出 Transformer。"))
    document = await _ready_document(api, pdf_bytes)
    url = f"/api/documents/{document['id']}/assistant/summary/stream"

    events = await _collect_sse(api, url, {})
    assert events[0]["type"] == "delta"
    assert events[0]["text"] == "研究问题："
    assert events[1]["type"] == "delta"
    assert events[1]["text"] == "本文提出 Transformer。"
    assert events[2]["type"] == "done"
    assert events[2]["content"] == "研究问题：本文提出 Transformer。"
    assert events[2]["model"] == "test-m"

    # The streamed result is persisted, so a second call serves it from cache.
    cached = await _collect_sse(api, url, {})
    assert cached[0]["type"] == "cached"
    assert cached[0]["summary"] == "研究问题：本文提出 Transformer。"
    assert respx.calls.call_count == 1  # only one AI call across both requests

    # force=true regenerates: streams deltas again instead of the cached copy.
    respx.post(AI_URL).mock(return_value=_sse_stream("重写：", "这是新摘要。"))
    regenerated = await _collect_sse(api, url + "?force=true", {})
    assert regenerated[0]["type"] == "delta"
    assert regenerated[0]["text"] == "重写："
    assert regenerated[-1]["type"] == "done"
    assert regenerated[-1]["content"] == "重写：这是新摘要。"
    assert respx.calls.call_count == 2


@respx.mock
async def test_summary_stream_reports_upstream_error(api: httpx.AsyncClient, pdf_bytes: bytes):
    await _configure_ai(api)
    respx.post(AI_URL).mock(return_value=httpx.Response(429, json={"error": {"message": "busy"}}))
    document = await _ready_document(api, pdf_bytes)
    events = await _collect_sse(
        api, f"/api/documents/{document['id']}/assistant/summary/stream", {}
    )
    assert events[0]["type"] == "error"
    assert "busy" in events[0]["message"]


# --- ask -------------------------------------------------------------------


@respx.mock
async def test_ask_streams_citations_then_answer(api: httpx.AsyncClient, two_column_pdf: Path):
    await _configure_ai(api)
    respx.post(AI_URL).mock(return_value=_sse_stream("本文提出了", "Transformer 架构。"))
    document = await _ready_document(api, two_column_pdf.read_bytes())

    events = await _collect_sse(
        api,
        f"/api/documents/{document['id']}/assistant/ask",
        {"question": "attention 机制是什么"},
    )
    kinds = [e["type"] for e in events]
    assert kinds[0] == "citations"  # sources arrive before any text
    assert "delta" in kinds
    assert kinds[-1] == "done"

    citations = events[0]["citations"]
    assert citations and all({"block_id", "page", "snippet"} <= set(c) for c in citations)
    assert events[-1]["content"] == "本文提出了Transformer 架构。"


@respx.mock
async def test_ask_retrieves_the_relevant_paragraph(api: httpx.AsyncClient, two_column_pdf: Path):
    """The prompt must contain the paragraph that answers the question."""
    await _configure_ai(api)
    route = respx.post(AI_URL).mock(return_value=_sse_stream("答案"))
    document = await _ready_document(api, two_column_pdf.read_bytes())

    await _collect_sse(
        api,
        f"/api/documents/{document['id']}/assistant/ask",
        {"question": "what about attention mechanisms in sequence modeling"},
    )
    prompt = json.loads(route.calls.last.request.content)["messages"][-1]["content"]
    assert "Attention mechanisms" in prompt
    assert "【相关段落】" in prompt


@respx.mock
async def test_ask_includes_the_cached_summary_as_context(
    api: httpx.AsyncClient, two_column_pdf: Path
):
    await _configure_ai(api)
    respx.post(AI_URL).mock(return_value=_completion("这是缓存的摘要内容"))
    document = await _ready_document(api, two_column_pdf.read_bytes())
    await api.get(f"/api/documents/{document['id']}/assistant/summary")

    route = respx.post(AI_URL).mock(return_value=_sse_stream("回答"))
    await _collect_sse(
        api, f"/api/documents/{document['id']}/assistant/ask", {"question": "总结一下"}
    )
    prompt = json.loads(route.calls.last.request.content)["messages"][-1]["content"]
    assert "这是缓存的摘要内容" in prompt
    assert "【文档摘要】" in prompt


@respx.mock
async def test_ask_works_without_a_summary(api: httpx.AsyncClient, pdf_bytes: bytes):
    """Questions must not require generating a summary first."""
    await _configure_ai(api)
    route = respx.post(AI_URL).mock(return_value=_sse_stream("直接回答"))
    document = await _ready_document(api, pdf_bytes)

    events = await _collect_sse(
        api, f"/api/documents/{document['id']}/assistant/ask", {"question": "这讲了什么"}
    )
    assert events[-1]["content"] == "直接回答"
    prompt = json.loads(route.calls.last.request.content)["messages"][-1]["content"]
    assert "【文档摘要】" not in prompt


@respx.mock
async def test_ask_falls_back_when_no_paragraph_matches(api: httpx.AsyncClient, pdf_bytes: bytes):
    """An off-topic question should still be grounded in the document's opening."""
    await _configure_ai(api)
    respx.post(AI_URL).mock(return_value=_sse_stream("资料不足"))
    document = await _ready_document(api, pdf_bytes)

    events = await _collect_sse(
        api,
        f"/api/documents/{document['id']}/assistant/ask",
        {"question": "quantum chromodynamics gluon confinement"},
    )
    assert events[0]["citations"], "无匹配时也应给出兜底引用"
    assert events[-1]["type"] == "done"


@respx.mock
async def test_ask_reports_upstream_error_in_the_stream(api: httpx.AsyncClient, pdf_bytes: bytes):
    await _configure_ai(api)
    respx.post(AI_URL).mock(
        return_value=httpx.Response(401, json={"error": {"message": "bad key"}})
    )
    document = await _ready_document(api, pdf_bytes)

    events = await _collect_sse(
        api, f"/api/documents/{document['id']}/assistant/ask", {"question": "问题"}
    )
    errors = [e for e in events if e["type"] == "error"]
    assert errors and "鉴权失败" in errors[0]["message"]


async def test_ask_without_ai_configured_streams_an_error(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _ready_document(api, pdf_bytes)
    events = await _collect_sse(
        api, f"/api/documents/{document['id']}/assistant/ask", {"question": "问题"}
    )
    assert events == [{"type": "error", "message": events[0]["message"]}]
    assert "尚未配置" in events[0]["message"]


@pytest.mark.parametrize("payload", [{"question": ""}, {"question": "x", "top_k": 0}, {}])
async def test_invalid_ask_payloads_are_rejected(
    api: httpx.AsyncClient, pdf_bytes: bytes, payload: dict
):
    document = await _ready_document(api, pdf_bytes)
    response = await api.post(f"/api/documents/{document['id']}/assistant/ask", json=payload)
    assert response.status_code == 422


# --- history ---------------------------------------------------------------


@respx.mock
async def test_history_records_both_turns(api: httpx.AsyncClient, pdf_bytes: bytes):
    await _configure_ai(api)
    respx.post(AI_URL).mock(return_value=_sse_stream("这是回答"))
    document = await _ready_document(api, pdf_bytes)
    await _collect_sse(
        api, f"/api/documents/{document['id']}/assistant/ask", {"question": "这是问题"}
    )

    history = (await api.get(f"/api/documents/{document['id']}/assistant/history")).json()
    assert [m["role"] for m in history] == ["user", "assistant"]
    assert history[0]["content"] == "这是问题"
    assert history[1]["content"] == "这是回答"
    assert history[1]["citations"]  # the answer keeps its sources


@respx.mock
async def test_prior_turns_are_replayed_to_the_model(api: httpx.AsyncClient, pdf_bytes: bytes):
    """Follow-up questions need the earlier exchange for pronouns to resolve."""
    await _configure_ai(api)
    respx.post(AI_URL).mock(return_value=_sse_stream("第一轮回答"))
    document = await _ready_document(api, pdf_bytes)
    url = f"/api/documents/{document['id']}/assistant/ask"
    await _collect_sse(api, url, {"question": "第一个问题"})

    route = respx.post(AI_URL).mock(return_value=_sse_stream("第二轮回答"))
    await _collect_sse(api, url, {"question": "那它的缺点呢"})

    messages = json.loads(route.calls.last.request.content)["messages"]
    replayed = [m["content"] for m in messages]
    assert "第一个问题" in replayed
    assert "第一轮回答" in replayed


@respx.mock
async def test_history_can_be_cleared(api: httpx.AsyncClient, pdf_bytes: bytes):
    await _configure_ai(api)
    respx.post(AI_URL).mock(return_value=_sse_stream("回答"))
    document = await _ready_document(api, pdf_bytes)
    await _collect_sse(api, f"/api/documents/{document['id']}/assistant/ask", {"question": "问题"})

    assert (
        await api.delete(f"/api/documents/{document['id']}/assistant/history")
    ).status_code == 204
    assert (await api.get(f"/api/documents/{document['id']}/assistant/history")).json() == []


@respx.mock
async def test_deleting_a_document_clears_its_conversation(
    api: httpx.AsyncClient, pdf_bytes: bytes
):
    await _configure_ai(api)
    respx.post(AI_URL).mock(return_value=_sse_stream("回答"))
    document = await _ready_document(api, pdf_bytes)
    await _collect_sse(api, f"/api/documents/{document['id']}/assistant/ask", {"question": "问题"})

    await api.delete(f"/api/documents/{document['id']}")
    assert (await api.get(f"/api/documents/{document['id']}/assistant/history")).status_code == 404


# --- in-document search ----------------------------------------------------


async def test_passage_search_ranks_hits(api: httpx.AsyncClient, two_column_pdf: Path):
    """Search needs no AI key — it is pure BM25 over the parsed blocks."""
    document = await _ready_document(api, two_column_pdf.read_bytes())
    hits = (
        await api.get(
            f"/api/documents/{document['id']}/assistant/search",
            params={"q": "attention mechanisms"},
        )
    ).json()
    assert hits
    assert "Attention mechanisms" in hits[0]["snippet"]
    assert hits[0]["score"] > 0
    assert hits[0]["page"] == 1


async def test_passage_search_with_no_match_is_empty(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _ready_document(api, pdf_bytes)
    hits = (
        await api.get(
            f"/api/documents/{document['id']}/assistant/search", params={"q": "zzzznonexistent"}
        )
    ).json()
    assert hits == []
