"""Free (key-less) translation engines.

Google's `translate_a/single` endpoint returns a nested array whose first element
holds one entry per sentence; sentences must be rejoined to recover the paragraph.
MyMemory is a plain JSON API and serves as the fallback. Bing's web endpoint needs
an anti-abuse token scraped from the page, which is rejected from some hosts — it
reports itself unavailable rather than failing silently.
"""

from __future__ import annotations

import json
import logging
import re
import time
from typing import Any

import httpx

from app.translation.base import TranslationEngine, TranslationError

logger = logging.getLogger(__name__)

_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

# Language codes differ per engine; normalise from the app's canonical codes.
_GOOGLE_LANGS = {"zh": "zh-CN", "zh-hans": "zh-CN", "zh-hant": "zh-TW"}
_MYMEMORY_LANGS = {"zh-cn": "zh-CN", "zh": "zh-CN", "zh-hans": "zh-CN", "auto": "en"}
_BING_LANGS = {"zh-cn": "zh-Hans", "zh": "zh-Hans", "zh-tw": "zh-Hant", "auto": "auto-detect"}


class GoogleFreeEngine(TranslationEngine):
    """Google's public web endpoint. No key, no quota published."""

    name = "google"
    label = "Google 翻译（免费）"
    kind = "free"
    max_concurrency = 5

    _URL = "https://translate.google.com/translate_a/single"

    async def _translate_batch(
        self, texts: list[str], source_lang: str, target_lang: str
    ) -> list[str]:
        return [await self._translate_single(t, source_lang, target_lang) for t in texts]

    async def _translate_single(self, text: str, source_lang: str, target_lang: str) -> str:
        params = {
            "client": "gtx",
            "sl": _GOOGLE_LANGS.get(source_lang.lower(), source_lang),
            "tl": _GOOGLE_LANGS.get(target_lang.lower(), target_lang),
            "dt": "t",
            "q": text,
        }
        try:
            response = await self._client.get(
                self._URL, params=params, headers={"User-Agent": _BROWSER_UA}
            )
            response.raise_for_status()
            payload = response.json()
        except httpx.HTTPError as exc:
            raise TranslationError(f"Google 翻译请求失败：{exc}") from exc
        except json.JSONDecodeError as exc:
            raise TranslationError("Google 翻译返回了非 JSON 响应") from exc

        return self._join_sentences(payload)

    @staticmethod
    def _join_sentences(payload: Any) -> str:
        """Concatenate the per-sentence translations in payload[0]."""
        if not isinstance(payload, list) or not payload or not isinstance(payload[0], list):
            raise TranslationError("无法解析 Google 翻译的响应结构")
        parts = [
            item[0]
            for item in payload[0]
            if isinstance(item, list) and item and isinstance(item[0], str)
        ]
        if not parts:
            raise TranslationError("Google 翻译返回了空结果")
        # Google echoes source newlines inside the segments; collapse the padding
        # they leave behind without touching intentional breaks.
        return re.sub(r"[ \t]+", " ", "".join(parts)).strip()


class MyMemoryEngine(TranslationEngine):
    """MyMemory translation memory API — key-less, ~5k chars/day per IP."""

    name = "mymemory"
    label = "MyMemory（免费备用）"
    kind = "free"
    max_concurrency = 2  # the public tier throttles aggressively

    _URL = "https://api.mymemory.translated.net/get"
    _CHAR_LIMIT = 500  # documented per-request maximum

    @property
    def char_limit(self) -> int:
        return self._CHAR_LIMIT

    async def _translate_batch(
        self, texts: list[str], source_lang: str, target_lang: str
    ) -> list[str]:
        return [await self._translate_single(t, source_lang, target_lang) for t in texts]

    async def _translate_single(self, text: str, source_lang: str, target_lang: str) -> str:
        source = _MYMEMORY_LANGS.get(source_lang.lower(), source_lang)
        target = _MYMEMORY_LANGS.get(target_lang.lower(), target_lang)
        try:
            response = await self._client.get(
                self._URL, params={"q": text, "langpair": f"{source}|{target}"}
            )
            response.raise_for_status()
            payload = response.json()
        except httpx.HTTPError as exc:
            raise TranslationError(f"MyMemory 请求失败：{exc}") from exc
        except json.JSONDecodeError as exc:
            raise TranslationError("MyMemory 返回了非 JSON 响应") from exc

        if payload.get("responseStatus") not in (200, "200"):
            detail = payload.get("responseDetails") or "未知错误"
            raise TranslationError(f"MyMemory 拒绝了请求：{detail}")
        translated = (payload.get("responseData") or {}).get("translatedText") or ""
        if not translated:
            raise TranslationError("MyMemory 返回了空结果")
        return str(translated).strip()


class BingFreeEngine(TranslationEngine):
    """Bing's web translator endpoint.

    Requires an anti-abuse token (`key`/`token`) plus the `IG`/`IID` request ids
    scraped from the translator page. The token is short-lived, so it is cached
    and refreshed on expiry. Some hosts have their tokens rejected with HTTP 401;
    `availability` surfaces that instead of letting every paragraph fail.
    """

    name = "bing"
    label = "必应翻译（免费）"
    kind = "free"
    max_concurrency = 3

    _PAGE_URL = "https://www.bing.com/translator"
    _API_URL = "https://www.bing.com/ttranslatev3"
    _TOKEN_TTL = 500  # seconds; the page advertises 3600 but rotates sooner

    _IG = re.compile(r'IG:"([^"]+)"')
    _IID = re.compile(r'data-iid="([^"]+)"')
    _PARAMS = re.compile(r"params_AbusePreventionHelper\s*=\s*\[([^\]]+)\]")

    def __init__(self, client: httpx.AsyncClient) -> None:
        super().__init__(client)
        self._credentials: dict[str, str] | None = None
        self._fetched_at = 0.0

    async def _get_credentials(self) -> dict[str, str]:
        if self._credentials and (time.monotonic() - self._fetched_at) < self._TOKEN_TTL:
            return self._credentials
        try:
            response = await self._client.get(
                self._PAGE_URL, headers={"User-Agent": _BROWSER_UA}, follow_redirects=True
            )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise TranslationError(f"无法加载必应翻译页面：{exc}") from exc

        page = response.text
        ig, iid, params = self._IG.search(page), self._IID.search(page), self._PARAMS.search(page)
        if not (ig and iid and params):
            raise TranslationError("必应翻译页面结构已变化，无法提取令牌")
        fields = [p.strip().strip('"') for p in params.group(1).split(",")]
        if len(fields) < 2:
            raise TranslationError("必应翻译令牌格式异常")

        self._credentials = {
            "ig": ig.group(1),
            "iid": iid.group(1),
            "key": fields[0],
            "token": fields[1],
        }
        self._fetched_at = time.monotonic()
        return self._credentials

    async def _probe_availability(self) -> tuple[bool, str]:
        """Bing's probe scrapes the page and translates a test string, so it is
        a real request. The base class caches the result and respects cooldown,
        so this only runs when the cached answer has gone stale."""
        try:
            await self._translate_single("ok", "en", "zh-CN")
        except TranslationError as exc:
            return False, str(exc)
        return True, ""

    async def _translate_batch(
        self, texts: list[str], source_lang: str, target_lang: str
    ) -> list[str]:
        return [await self._translate_single(t, source_lang, target_lang) for t in texts]

    async def _translate_single(self, text: str, source_lang: str, target_lang: str) -> str:
        creds = await self._get_credentials()
        url = f"{self._API_URL}?isVertical=1&&IG={creds['ig']}&IID={creds['iid']}"
        data = {
            "fromLang": _BING_LANGS.get(source_lang.lower(), source_lang),
            "to": _BING_LANGS.get(target_lang.lower(), target_lang),
            "text": text,
            "token": creds["token"],
            "key": creds["key"],
        }
        try:
            response = await self._client.post(
                url,
                data=data,
                headers={
                    "User-Agent": _BROWSER_UA,
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Referer": self._PAGE_URL,
                    "Origin": "https://www.bing.com",
                },
            )
        except httpx.HTTPError as exc:
            raise TranslationError(f"必应翻译请求失败：{exc}") from exc

        if response.status_code == 401:
            # Token rejected: drop it so the next attempt re-scrapes the page.
            self._credentials = None
            raise TranslationError("必应翻译拒绝了访问令牌（该出口 IP 可能被限制）")
        if response.status_code >= 400:
            raise TranslationError(f"必应翻译返回 HTTP {response.status_code}")

        try:
            payload = response.json()
        except json.JSONDecodeError as exc:
            raise TranslationError("必应翻译返回了非 JSON 响应") from exc

        if isinstance(payload, dict):
            raise TranslationError(f"必应翻译报错：{payload.get('errorMessage') or payload}")
        try:
            return str(payload[0]["translations"][0]["text"]).strip()
        except (KeyError, IndexError, TypeError) as exc:
            raise TranslationError("无法解析必应翻译的响应结构") from exc
