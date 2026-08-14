"""Engine tests.

Network is mocked with respx so the suite is deterministic in CI. Tests that hit
the real services are marked `live` and deselected by default.
"""

from __future__ import annotations

import json
import time

import httpx
import pytest
import respx

from app.translation.ai import AIEngine
from app.translation.base import TranslationError, cache_key, split_long_text
from app.translation.free import BingFreeEngine, GoogleFreeEngine, MyMemoryEngine

GOOGLE_URL = "https://translate.google.com/translate_a/single"
MYMEMORY_URL = "https://api.mymemory.translated.net/get"
AI_URL = "https://ai.example.com/v1/chat/completions"


@pytest.fixture
async def client():
    async with httpx.AsyncClient() as c:
        yield c


# --- helpers ---------------------------------------------------------------


def test_translate_token_budget_has_a_high_floor_for_short_text():
    """A short paragraph must still get a generous budget: a reasoning model
    burns thousands of tokens on thinking, and a too-small max_tokens cuts it
    off before any `content` is emitted."""
    from app.translation.ai import AIEngine

    assert AIEngine._translate_token_budget(10) == 8000  # short → floor
    assert AIEngine._translate_token_budget(500) == 8000  # still under floor
    assert AIEngine._translate_token_budget(6000) == 12400  # grows with length
    assert AIEngine._translate_token_budget(20000) == 16384  # capped


def test_split_long_text_keeps_short_text_intact():
    assert split_long_text("hello world", 100) == ["hello world"]


def test_split_long_text_breaks_on_sentence_boundaries():
    text = "First sentence here. Second sentence here. Third sentence here."
    parts = split_long_text(text, 30)
    assert len(parts) > 1
    assert all(len(p) <= 30 for p in parts)
    # Splitting must be lossless apart from the boundary whitespace.
    assert "".join(parts).replace(" ", "") == text.replace(" ", "")


def test_split_long_text_hard_wraps_an_oversized_sentence():
    parts = split_long_text("x" * 250, 100)
    assert [len(p) for p in parts] == [100, 100, 50]


def test_cache_key_is_sensitive_to_every_field():
    base = cache_key("hi", "google", "en", "zh-CN")
    assert base == cache_key("hi", "google", "en", "zh-CN")
    assert base != cache_key("hi", "bing", "en", "zh-CN")
    assert base != cache_key("hi", "google", "en", "ja")
    assert base != cache_key("ho", "google", "en", "zh-CN")


# --- reasoning-model delta parsing -------------------------------------------


def test_parse_delta_prefers_content():
    """A normal model puts the answer in `content`; reasoning stays empty."""
    from app.translation.ai import AIClient

    chunk = '{"choices": [{"delta": {"content": "答案", "reasoning": "思考"}}]}'
    assert AIClient._parse_delta(chunk) == ("", "答案")


def test_parse_delta_returns_reasoning_for_qwen_style_models():
    """Qwen3 / vLLM put chain-of-thought in `reasoning` before `content`."""
    from app.translation.ai import AIClient

    chunk = '{"choices": [{"delta": {"reasoning": "第1页 Rule 1"}}]}'
    assert AIClient._parse_delta(chunk) == ("第1页 Rule 1", "")


def test_parse_delta_returns_reasoning_for_openai_deepseek_style_models():
    """OpenAI o-series / DeepSeek-R1 use `reasoning_content`."""
    from app.translation.ai import AIClient

    chunk = '{"choices": [{"delta": {"reasoning_content": "thinking"}}]}'
    assert AIClient._parse_delta(chunk) == ("thinking", "")


def test_parse_delta_returns_empty_pair_for_non_standard_chunk():
    from app.translation.ai import AIClient

    assert AIClient._parse_delta("not json") == ("", "")
    assert AIClient._parse_delta('{"choices": []}') == ("", "")
    assert AIClient._parse_delta('{"choices": [{"delta": {}}]}') == ("", "")


# --- throttle cooldown ------------------------------------------------------


@respx.mock
async def test_engine_trips_cooldown_on_rate_limit(client):
    """A 429 must pause the engine instead of letting the next call retry it."""
    respx.get(GOOGLE_URL).mock(
        side_effect=[httpx.Response(429), httpx.Response(200, json=_google_payload("你好"))]
    )
    engine = GoogleFreeEngine(client)
    with pytest.raises(TranslationError, match="429"):
        await engine.translate_one("hello", "en", "zh-CN")

    assert engine.in_cooldown
    assert engine.cooldown_remaining() > 0
    # A request while cooling down fails immediately without hitting the network.
    with pytest.raises(TranslationError, match="过于频繁"):
        await engine.translate_one("hello", "en", "zh-CN")
    assert len(respx.calls) == 1  # only the original throttled request was sent


@respx.mock
async def test_engine_cooldown_clears_after_success(client):
    """A successful call resets the breaker so a healthy engine is reused."""
    respx.get(GOOGLE_URL).mock(
        side_effect=[httpx.Response(429), httpx.Response(200, json=_google_payload("你好"))]
    )
    engine = GoogleFreeEngine(client)
    with pytest.raises(TranslationError, match="429"):
        await engine.translate_one("hello", "en", "zh-CN")
    assert engine.in_cooldown
    # Once the window elapses (simulated), a success clears the breaker.
    engine._cooldown_until = time.monotonic() - 1
    result = await engine.translate_one("hello", "en", "zh-CN")
    assert result == "你好"
    assert not engine.in_cooldown


@respx.mock
async def test_non_throttle_error_does_not_trip_cooldown(client):
    """Unrelated errors (bad structure) must not pause the engine."""
    respx.get(GOOGLE_URL).mock(return_value=httpx.Response(200, json={"unexpected": True}))
    engine = GoogleFreeEngine(client)
    with pytest.raises(TranslationError, match="响应结构"):
        await engine.translate_one("hello", "en", "zh-CN")
    assert not engine.in_cooldown


async def test_availability_reports_cooldown(client):
    engine = GoogleFreeEngine(client)
    engine._cooldown_until = 1e18
    engine._cooldown_reason = "429 Too Many Requests"
    available, detail = await engine.availability()
    assert available is False
    assert "限流" in detail


@respx.mock
async def test_bing_availability_is_cached_across_calls(client):
    """The probe hits Bing, so it must not run on every page load."""
    page = respx.get("https://www.bing.com/translator").mock(
        return_value=httpx.Response(200, text=_BING_PAGE)
    )
    respx.post(url__startswith="https://www.bing.com/ttranslatev3").mock(
        return_value=httpx.Response(200, json=[{"translations": [{"text": "ok"}]}])
    )
    engine = BingFreeEngine(client)
    available, detail = await engine.availability()
    assert available is True and not detail
    # A second call within the TTL reuses the cached result — no new probe.
    available, detail = await engine.availability()
    assert available is True
    assert page.call_count == 1


@respx.mock
async def test_bing_availability_respects_translation_cooldown(client):
    """A real translation that trips the cooldown makes the probe say 'no'."""
    respx.get("https://www.bing.com/translator").mock(
        return_value=httpx.Response(200, text=_BING_PAGE)
    )
    respx.post(url__startswith="https://www.bing.com/ttranslatev3").mock(
        return_value=httpx.Response(429)
    )
    engine = BingFreeEngine(client)
    with pytest.raises(TranslationError, match="429"):
        await engine.translate_one("hello", "en", "zh-CN")
    available, detail = await engine.availability()
    assert available is False
    assert "限流" in detail


# --- Google ----------------------------------------------------------------


def _google_payload(*sentences: str):
    return [[[s, "src", None, None, 3] for s in sentences], None, "en"]


@respx.mock
async def test_google_joins_sentence_segments(client):
    respx.get(GOOGLE_URL).mock(
        return_value=httpx.Response(
            200, json=_google_payload("循环神经网络已建立。", "它们是最先进的。")
        )
    )
    engine = GoogleFreeEngine(client)
    result = await engine.translate_one("...", "en", "zh-CN")
    assert result == "循环神经网络已建立。它们是最先进的。"


@respx.mock
async def test_google_normalises_target_language_code(client):
    route = respx.get(GOOGLE_URL).mock(
        return_value=httpx.Response(200, json=_google_payload("你好"))
    )
    await GoogleFreeEngine(client).translate_one("hello", "auto", "zh")
    assert route.calls.last.request.url.params["tl"] == "zh-CN"


@respx.mock
async def test_google_raises_on_http_error(client):
    respx.get(GOOGLE_URL).mock(return_value=httpx.Response(500))
    with pytest.raises(TranslationError, match="Google"):
        await GoogleFreeEngine(client).translate_one("hello", "en", "zh-CN")


@respx.mock
async def test_google_raises_on_unexpected_structure(client):
    respx.get(GOOGLE_URL).mock(return_value=httpx.Response(200, json={"unexpected": True}))
    with pytest.raises(TranslationError, match="响应结构"):
        await GoogleFreeEngine(client).translate_one("hello", "en", "zh-CN")


# --- ordering & blanks -----------------------------------------------------


@respx.mock
async def test_translate_preserves_order_under_concurrency(client):
    """Results must line up with inputs positionally — alignment depends on it."""
    mapping = {"one": "一", "two": "二", "three": "三", "four": "四", "five": "五"}

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_google_payload(mapping[request.url.params["q"]]))

    respx.get(GOOGLE_URL).mock(side_effect=handler)
    result = await GoogleFreeEngine(client).translate(list(mapping), "en", "zh-CN")
    assert result == list(mapping.values())


@respx.mock
async def test_blank_inputs_are_not_sent_upstream(client):
    route = respx.get(GOOGLE_URL).mock(
        return_value=httpx.Response(200, json=_google_payload("你好"))
    )
    result = await GoogleFreeEngine(client).translate(["", "hello", "   "], "en", "zh-CN")
    assert result == ["", "你好", ""]
    assert route.call_count == 1


async def test_empty_input_list_short_circuits(client):
    assert await GoogleFreeEngine(client).translate([], "en", "zh-CN") == []


# --- MyMemory --------------------------------------------------------------


@respx.mock
async def test_mymemory_returns_translation(client):
    respx.get(MYMEMORY_URL).mock(
        return_value=httpx.Response(
            200, json={"responseStatus": 200, "responseData": {"translatedText": "注意力机制"}}
        )
    )
    assert await MyMemoryEngine(client).translate_one("attention", "en", "zh-CN") == "注意力机制"


@respx.mock
async def test_mymemory_surfaces_quota_errors(client):
    respx.get(MYMEMORY_URL).mock(
        return_value=httpx.Response(
            200, json={"responseStatus": 403, "responseDetails": "DAILY LIMIT EXCEEDED"}
        )
    )
    with pytest.raises(TranslationError, match="DAILY LIMIT"):
        await MyMemoryEngine(client).translate_one("x", "en", "zh-CN")


@respx.mock
async def test_mymemory_splits_at_its_500_char_limit(client):
    route = respx.get(MYMEMORY_URL).mock(
        return_value=httpx.Response(
            200, json={"responseStatus": 200, "responseData": {"translatedText": "片段"}}
        )
    )
    long_text = " ".join(["This is a sentence of moderate length."] * 40)
    await MyMemoryEngine(client).translate_one(long_text, "en", "zh-CN")
    assert route.call_count > 1
    for call in route.calls:
        assert len(call.request.url.params["q"]) <= 500


# --- Bing ------------------------------------------------------------------

_BING_PAGE = """
<html><script>var IG:"ABC123";</script>
<div data-iid="translator.5023"></div>
<script>var params_AbusePreventionHelper = [1785762517170,"TOKEN_XYZ",3600000];</script>
</html>
"""


@respx.mock
async def test_bing_scrapes_token_then_translates(client):
    respx.get("https://www.bing.com/translator").mock(
        return_value=httpx.Response(200, text=_BING_PAGE)
    )
    route = respx.post(url__startswith="https://www.bing.com/ttranslatev3").mock(
        return_value=httpx.Response(200, json=[{"translations": [{"text": "你好世界"}]}])
    )
    assert await BingFreeEngine(client).translate_one("hello world", "en", "zh-CN") == "你好世界"

    request = route.calls.last.request
    body = dict(pair.split("=", 1) for pair in request.content.decode().split("&"))
    assert body["token"] == "TOKEN_XYZ"
    assert body["key"] == "1785762517170"
    assert body["to"] == "zh-Hans"  # Bing uses its own language codes
    assert "IG=ABC123" in str(request.url)


@respx.mock
async def test_bing_reports_rejected_token_clearly(client):
    """A 401 here is an environment problem, not a bug — the message must say so."""
    respx.get("https://www.bing.com/translator").mock(
        return_value=httpx.Response(200, text=_BING_PAGE)
    )
    respx.post(url__startswith="https://www.bing.com/ttranslatev3").mock(
        return_value=httpx.Response(401, json={"ShowCaptcha": False})
    )
    engine = BingFreeEngine(client)
    with pytest.raises(TranslationError, match="令牌"):
        await engine.translate_one("hello", "en", "zh-CN")
    available, detail = await engine.availability()
    assert available is False and detail


@respx.mock
async def test_bing_detects_page_structure_change(client):
    respx.get("https://www.bing.com/translator").mock(
        return_value=httpx.Response(200, text="<html>redesigned</html>")
    )
    with pytest.raises(TranslationError, match="页面结构"):
        await BingFreeEngine(client).translate_one("hello", "en", "zh-CN")


@respx.mock
async def test_bing_caches_the_token_across_calls(client):
    page = respx.get("https://www.bing.com/translator").mock(
        return_value=httpx.Response(200, text=_BING_PAGE)
    )
    respx.post(url__startswith="https://www.bing.com/ttranslatev3").mock(
        return_value=httpx.Response(200, json=[{"translations": [{"text": "译"}]}])
    )
    engine = BingFreeEngine(client)
    await engine.translate_one("a", "en", "zh-CN")
    await engine.translate_one("b", "en", "zh-CN")
    assert page.call_count == 1


# --- AI engine -------------------------------------------------------------


class _MutableConfig:
    """Mimics a User row for engine tests: attribute access + dict update."""

    def __init__(self, **kwargs):
        self.__dict__.update(kwargs)

    def update(self, values: dict):
        self.__dict__.update(values)


@pytest.fixture
def ai_configured():
    from app import user_config

    cfg = _MutableConfig(
        default_engine="google",
        default_target_lang="zh-CN",
        ai_base_url="https://ai.example.com/v1",
        ai_api_key="k",
        ai_model="test-model",
        ai_translate_model="",
        ai_auth_scheme="bearer",
        ai_extra_headers="",
    )
    user_config._current.set(user_config.UserConfig(cfg))
    yield cfg
    user_config._current.set(None)


def _ai_stream(content: str):
    """A streaming (SSE) completion body, which the AI engine now uses."""
    lines = [
        f"data: {json.dumps({'choices': [{'delta': {'content': content}}]})}\n\n",
        "data: [DONE]\n\n",
    ]
    return httpx.Response(200, text="".join(lines))


@respx.mock
async def test_ai_translates_each_paragraph_in_its_own_request(client, ai_configured):
    """Cross-paragraph batching via `<<<n>>>` markers is unsafe: the model can
    return all markers but shuffle the content between them, and there is no
    way to detect that. One paragraph per request is the only guarantee."""
    route = respx.post(AI_URL).mock(return_value=_ai_stream("单段译文"))
    result = await AIEngine(client).translate(["First para.", "Second para."], "en", "zh-CN")
    assert result == ["单段译文", "单段译文"]
    assert route.call_count == 2  # one request per paragraph


@respx.mock
async def test_ai_marker_batch_recovers_missing_markers(client, ai_configured):
    """The marker path is still used for long-paragraph chunks; a missing
    marker must trigger a single retry for that chunk, not a silent loss."""
    responses = [
        _ai_stream("<<<1>>>\n第一块\n\n<<<3>>>\n第三块"),  # <<<2>>> missing
        _ai_stream("第二块"),
    ]
    respx.post(AI_URL).mock(side_effect=responses)
    engine = AIEngine(client)
    result = await engine._translate_batch(["a", "b", "c"], "en", "zh-CN")
    assert result == ["第一块", "第二块", "第三块"]
    assert respx.calls.call_count == 2


@respx.mock
async def test_ai_ignores_reasoning_content(client, ai_configured):
    """Reasoning models stream a scratchpad in `reasoning`; only content counts.
    The translation must not contain the chain-of-thought."""
    respx.post(AI_URL).mock(
        return_value=httpx.Response(
            200,
            text=f"data: {json.dumps({'choices': [{'delta': {'reasoning': '让我想想...'}}]})}\n\n"
            f"data: {json.dumps({'choices': [{'delta': {'content': '译文'}}]})}\n\n"
            "data: [DONE]\n\n",
        )
    )
    assert await AIEngine(client).translate_one("text", "en", "zh-CN") == "译文"


@respx.mock
async def test_ai_translate_rejects_reasoning_only_output(client, ai_configured):
    """A model that only streams `reasoning` (no `content`) has no translation
    to return. The scratchpad must not be surfaced as a translation — report a
    clear failure instead of silently returning the analysis."""
    respx.post(AI_URL).mock(
        return_value=httpx.Response(
            200,
            text=f"data: {json.dumps({'choices': [{'delta': {'reasoning': '分析过程'}}]})}\n\n"
            f"data: {json.dumps({'choices': [{'delta': {'reasoning': '继续分析'}}]})}\n\n"
            "data: [DONE]\n\n",
        )
    )
    with pytest.raises(TranslationError, match="未返回内容"):
        await AIEngine(client).translate_one("text", "en", "zh-CN")


@respx.mock
async def test_ai_translate_requests_no_thinking_and_retries_on_400(client, ai_configured):
    """Translation asks the gateway to skip chain-of-thought so the answer lands
    in `content`; a gateway that rejects the param (400) must retry without it."""
    route = respx.post(AI_URL).mock(
        side_effect=[
            httpx.Response(400, json={"error": {"message": "unknown param chat_template_kwargs"}}),
            httpx.Response(
                200,
                text=f"data: {json.dumps({'choices': [{'delta': {'content': '译文'}}]})}\n\n"
                "data: [DONE]\n\n",
            ),
        ]
    )
    assert await AIEngine(client).translate_one("text", "en", "zh-CN") == "译文"

    # First call carries the disable-thinking kwarg; the retry drops it.
    first = json.loads(route.calls[0].request.content)
    second = json.loads(route.calls[1].request.content)
    assert first["chat_template_kwargs"] == {"enable_thinking": False}
    assert "chat_template_kwargs" not in second
    assert route.call_count == 2


@respx.mock
async def test_ai_reports_auth_and_rate_limit_distinctly(client, ai_configured):
    respx.post(AI_URL).mock(
        return_value=httpx.Response(401, json={"error": {"message": "invalid key"}})
    )
    with pytest.raises(TranslationError, match="鉴权失败"):
        await AIEngine(client).translate_one("x", "en", "zh-CN")

    respx.post(AI_URL).mock(
        return_value=httpx.Response(429, json={"error": {"message": "slow down"}})
    )
    with pytest.raises(TranslationError, match="限流"):
        await AIEngine(client).translate_one("x", "en", "zh-CN")


async def test_ai_requires_configuration(client):
    from app import user_config

    user_config._current.set(None)  # no user context → env defaults only (no key)
    engine = AIEngine(client)
    available, detail = await engine.availability()
    assert available is False and "api_key" in detail
    with pytest.raises(TranslationError, match="尚未配置"):
        await engine.translate_one("x", "en", "zh-CN")


@respx.mock
async def test_ai_accepts_a_full_completions_url(client, ai_configured):
    """Users paste either ".../v1" or the full endpoint; both must work."""
    ai_configured.update({"ai_base_url": "https://ai.example.com/v1/chat/completions"})
    route = respx.post(AI_URL).mock(return_value=_ai_stream("好"))
    await AIEngine(client).translate_one("x", "en", "zh-CN")
    assert route.call_count == 1


def test_ai_marker_parser_tolerates_spacing_variants():
    parsed = AIEngine._split_markers("<<< 1 >>>\nfirst\n<<<2>>> second", 2)
    assert parsed == ["first", "second"]


def test_ai_marker_parser_ignores_out_of_range_markers():
    assert AIEngine._split_markers("<<<9>>>\nstray", 2) == ["", ""]


def test_ai_marker_parser_accepts_unmarked_single_paragraph():
    assert AIEngine._split_markers("just the translation", 1) == ["just the translation"]
