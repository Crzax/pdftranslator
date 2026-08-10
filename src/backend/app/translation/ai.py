"""OpenAI-compatible AI client and translation engine.

Works with any endpoint exposing `/chat/completions` — OpenAI, NVIDIA NIM,
DeepSeek, Moonshot, SiliconFlow, Ollama, vLLM — configured as base URL + key.

Bulk paragraph translation batches several paragraphs into one request with
numbered markers, which cuts request count (important under per-minute rate
limits) and gives the model surrounding context for better word choices.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import AsyncIterator

import httpx

from app.translation.base import TranslationEngine, TranslationError
from app.user_config import get_user_config

logger = logging.getLogger(__name__)

AI_CHAR_LIMIT = 6000

_LANG_NAMES = {
    "zh-cn": "简体中文",
    "zh": "简体中文",
    "zh-hans": "简体中文",
    "zh-tw": "繁體中文",
    "en": "English",
    "ja": "日本語",
    "ko": "한국어",
    "fr": "français",
    "de": "Deutsch",
    "es": "español",
    "ru": "русский",
}

_TRANSLATE_SYSTEM = (
    "你是专业的学术文献翻译引擎。规则：\n"
    "1. 逐段翻译为{lang}，忠实原意，不增删内容，不作解释或评论。\n"
    "2. 保留专业术语的准确性；广为人知的缩写（如 GPU、BERT、API）保持原文。\n"
    "3. 保留原文的数学符号、变量名、公式与引用编号（如 [12]、Figure 3）。\n"
    "4. 输出使用与输入完全一致的编号标记，格式为 <<<n>>>，其后紧跟该段译文。\n"
    "5. 不要输出任何编号标记以外的额外文本。"
)

_MARKER = re.compile(r"<<<\s*(\d+)\s*>>>")


def language_name(code: str) -> str:
    return _LANG_NAMES.get(code.lower(), code)


class AIClient:
    """Thin wrapper over an OpenAI-compatible chat completions endpoint."""

    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client

    @property
    def _config(self):
        return get_user_config()

    def is_configured(self) -> bool:
        if not self._config.ai_base_url:
            return False
        # With header-based auth there is no api_key to check.
        if self._config.ai_auth_scheme == "none":
            return bool(self._config.ai_extra_headers)
        return bool(self._config.ai_api_key)

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        # Internal gateways often authenticate with their own headers instead of
        # (or in addition to) a bearer token, so both parts are configurable.
        if self._config.ai_auth_scheme != "none" and self._config.ai_api_key:
            headers["Authorization"] = f"Bearer {self._config.ai_api_key}"
        headers.update(self._config.ai_extra_headers)
        return headers

    def _url(self) -> str:
        base = self._config.ai_base_url
        # Accept both ".../v1" and ".../v1/chat/completions" as the configured URL.
        if base.endswith("/chat/completions"):
            return base
        return f"{base}/chat/completions"

    def _require_config(self) -> None:
        if not self.is_configured():
            raise TranslationError("尚未配置 AI 接口，请在设置中填写 base_url 与 api_key")

    @property
    def model(self) -> str:
        return self._config.ai_model

    async def complete(
        self,
        messages: list[dict[str, str]],
        *,
        model: str | None = None,
        temperature: float = 0.2,
        max_tokens: int = 4096,
        timeout: float = 180.0,
    ) -> str:
        """Return the assistant message content for a non-streaming request."""
        self._require_config()
        payload = {
            "model": model or self._config.ai_model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
            "stream": False,
        }
        try:
            response = await self._client.post(
                self._url(), headers=self._headers(), json=payload, timeout=timeout
            )
        except httpx.HTTPError as exc:
            raise TranslationError(f"AI 接口请求失败：{exc}") from exc

        if response.status_code >= 400:
            raise TranslationError(self._error_detail(response))
        try:
            data = response.json()
            message = data["choices"][0]["message"]
        except (json.JSONDecodeError, KeyError, IndexError) as exc:
            raise TranslationError("无法解析 AI 接口的响应结构") from exc

        # Reasoning models put the answer in `content` and their scratchpad in
        # `reasoning_content`; only the former is wanted.
        return (message.get("content") or "").strip()

    async def stream(
        self,
        messages: list[dict[str, str]],
        *,
        model: str | None = None,
        temperature: float = 0.3,
        max_tokens: int = 4096,
        timeout: float = 300.0,
    ) -> AsyncIterator[str]:
        """Yield content deltas from a streaming request."""
        self._require_config()
        payload = {
            "model": model or self._config.ai_model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
            "stream": True,
        }
        try:
            async with self._client.stream(
                "POST",
                self._url(),
                headers={**self._headers(), "Accept": "text/event-stream"},
                json=payload,
                timeout=timeout,
            ) as response:
                if response.status_code >= 400:
                    await response.aread()
                    raise TranslationError(self._error_detail(response))
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    chunk = line[5:].strip()
                    if not chunk or chunk == "[DONE]":
                        if chunk == "[DONE]":
                            break
                        continue
                    delta = self._parse_delta(chunk)
                    if delta:
                        yield delta
        except httpx.HTTPError as exc:
            raise TranslationError(f"AI 流式请求失败：{exc}") from exc

    @staticmethod
    def _parse_delta(chunk: str) -> str:
        try:
            data = json.loads(chunk)
            return data["choices"][0].get("delta", {}).get("content") or ""
        except (json.JSONDecodeError, KeyError, IndexError):
            return ""

    @staticmethod
    def _error_detail(response: httpx.Response) -> str:
        try:
            body = response.json()
            detail = body.get("error", {}).get("message") or body.get("message") or body
        except json.JSONDecodeError:
            detail = response.text[:200]
        if response.status_code == 401:
            return f"AI 接口鉴权失败（401）：{detail}"
        if response.status_code == 429:
            return f"AI 接口触发限流（429）：{detail}"
        return f"AI 接口返回 HTTP {response.status_code}：{detail}"


class AIEngine(TranslationEngine):
    """Translation via an LLM, with numbered-marker batching."""

    name = "ai"
    label = "AI 翻译（OpenAI 兼容接口）"
    kind = "ai"
    # Each paragraph is translated in its own request. The engine can still batch
    # the *chunks* of one long paragraph (via `split_long_text` in the base
    # runner), but never across paragraphs: the `<<<n>>>` marker scheme assumes
    # the model outputs content in the requested order, and models occasionally
    # shuffle them. A cross-paragraph swap is undetectable here — the markers
    # are all present and the content is just under the wrong number — so the
    # only safe choice is one paragraph per request. `max_concurrency` keeps
    # throughput acceptable.
    batch_size = 1
    max_concurrency = 3

    def __init__(self, client: httpx.AsyncClient) -> None:
        super().__init__(client)
        self._ai = AIClient(client)

    @property
    def char_limit(self) -> int:
        return AI_CHAR_LIMIT

    async def availability(self) -> tuple[bool, str]:
        if not self._ai.is_configured():
            return False, "未配置 base_url 或 api_key"
        return True, ""

    async def _translate_batch(
        self, texts: list[str], source_lang: str, target_lang: str
    ) -> list[str]:
        if not texts:
            return []
        if len(texts) == 1:
            return [await self._translate_single(texts[0], target_lang)]

        system = _TRANSLATE_SYSTEM.format(lang=language_name(target_lang))
        numbered = "\n\n".join(f"<<<{i + 1}>>>\n{t}" for i, t in enumerate(texts))
        raw = await self._ai.complete(
            [
                {"role": "system", "content": system},
                {"role": "user", "content": numbered},
            ],
            model=get_user_config().ai_translate_model,
            temperature=0.2,
            max_tokens=min(8192, 400 + sum(len(t) for t in texts)),
        )
        parsed = self._split_markers(raw, len(texts))

        # A model that ignored the marker format leaves gaps; retry those alone
        # rather than dropping paragraphs from the document.
        missing = [i for i, value in enumerate(parsed) if not value.strip()]
        if missing:
            logger.info("AI 批量翻译有 %d 段未按标记返回，改为逐段重试", len(missing))
            retried = await asyncio.gather(
                *(self._translate_single(texts[i], target_lang) for i in missing),
                return_exceptions=True,
            )
            for index, value in zip(missing, retried, strict=True):
                if isinstance(value, BaseException):
                    raise value
                parsed[index] = value
        return parsed

    async def _translate_single(self, text: str, target_lang: str) -> str:
        system = (
            f"你是专业的学术文献翻译引擎。将用户提供的内容翻译为{language_name(target_lang)}，"
            "忠实原意，保留术语、公式与引用编号，只输出译文本身。"
        )
        return await self._ai.complete(
            [{"role": "system", "content": system}, {"role": "user", "content": text}],
            model=get_user_config().ai_translate_model,
            temperature=0.2,
            max_tokens=min(8192, 400 + len(text) * 2),
        )

    @staticmethod
    def _split_markers(raw: str, expected: int) -> list[str]:
        """Recover per-paragraph text from `<<<n>>>`-delimited output."""
        results = ["" for _ in range(expected)]
        matches = list(_MARKER.finditer(raw))
        if not matches:
            # No markers at all: only trustworthy when a single paragraph was sent.
            if expected == 1:
                results[0] = raw.strip()
            return results

        for i, match in enumerate(matches):
            index = int(match.group(1)) - 1
            if not 0 <= index < expected:
                continue
            end = matches[i + 1].start() if i + 1 < len(matches) else len(raw)
            results[index] = raw[match.end() : end].strip()
        return results
