"""Translation engine contract and shared helpers.

Every engine takes a list of texts and returns a list of the same length, so the
document pipeline can keep paragraphs aligned by position. Engines are stateless;
the HTTP client is shared and injected.
"""

from __future__ import annotations

import asyncio
import hashlib
import re
import time
from abc import ABC, abstractmethod

import httpx

# Requests over this many characters get split before hitting a free engine.
FREE_ENGINE_CHAR_LIMIT = 1800
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?。！？；;])\s+")

# A free engine that gets throttled must back off, not be retried on the next
# paragraph. Free endpoints (Google, MyMemory) enforce per-IP quotas; a burst of
# fallback requests from a shared egress IP is what gets an IP blocked. Once an
# engine trips this cooldown the fallback chain skips it, so the same IP stops
# being hammered and only comes back after the window elapses.
_THROTTLE_COOLDOWN_SECONDS = 60.0

# Error messages we treat as "the upstream is throttling us" — anything that
# should pause the engine instead of being retried immediately.
_THROTTLE_PATTERN = re.compile(
    r"\b(429|5\d\d)\b|rate.?limit|too many|quota|limit exceeded|超限|频繁", re.IGNORECASE
)


class TranslationError(RuntimeError):
    """An engine could not produce a translation."""


def cache_key(text: str, engine: str, source_lang: str, target_lang: str) -> str:
    raw = f"{engine}\x00{source_lang}\x00{target_lang}\x00{text}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def split_long_text(text: str, limit: int = FREE_ENGINE_CHAR_LIMIT) -> list[str]:
    """Split on sentence boundaries so each part fits an engine's length limit.

    A single sentence longer than the limit is hard-wrapped as a last resort.
    """
    if len(text) <= limit:
        return [text]

    parts: list[str] = []
    buffer = ""
    for sentence in _SENTENCE_SPLIT.split(text):
        if not sentence:
            continue
        candidate = f"{buffer} {sentence}".strip() if buffer else sentence
        if len(candidate) <= limit:
            buffer = candidate
            continue
        if buffer:
            parts.append(buffer)
        while len(sentence) > limit:
            parts.append(sentence[:limit])
            sentence = sentence[limit:]
        buffer = sentence
    if buffer:
        parts.append(buffer)
    return parts


class TranslationEngine(ABC):
    """Base class for all engines.

    Subclasses implement `_translate_batch`; `translate` adds length splitting
    and concurrency control on top.
    """

    name: str = ""
    label: str = ""
    kind: str = "free"  # "free" | "ai"
    #: Texts sent per upstream request. 1 means one request per paragraph.
    batch_size: int = 1
    #: Upstream requests issued in parallel.
    max_concurrency: int = 4

    #: How long a cached availability probe stays valid. A probe may hit the
    #: upstream (Bing), so we must not run one on every page load.
    availability_ttl: float = 30.0

    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client
        # Monotonic deadline while the engine is cooling down after being
        # throttled. `0.0` means healthy.
        self._cooldown_until = 0.0
        self._cooldown_reason = ""
        # Cached `(available, detail)` from the last probe, plus its timestamp.
        self._availability: tuple[bool, str] | None = None
        self._availability_at = 0.0

    @property
    def in_cooldown(self) -> bool:
        """True while the engine is temporarily paused after a throttle."""
        return time.monotonic() < self._cooldown_until

    def cooldown_remaining(self) -> float:
        """Seconds left in the current cooldown window (0 when healthy)."""
        return max(0.0, self._cooldown_until - time.monotonic())

    def _note_success(self) -> None:
        """Clear any cooldown after a successful call."""
        self._cooldown_until = 0.0
        self._cooldown_reason = ""

    def _note_failure(self, exc: TranslationError) -> None:
        """Trip the cooldown when the failure looks like upstream throttling."""
        if _THROTTLE_PATTERN.search(str(exc)):
            self._cooldown_until = time.monotonic() + _THROTTLE_COOLDOWN_SECONDS
            self._cooldown_reason = str(exc)

    async def availability(self) -> tuple[bool, str]:
        """Whether the engine can be used right now, plus a human-readable reason.

        The result is cached for `availability_ttl` seconds so an engine whose
        probe needs a real upstream request (Bing) is not hit on every page load.
        A throttled engine reports itself unavailable without probing again.
        """
        if self.in_cooldown:
            return (
                False,
                f"暂时限流（约 {self.cooldown_remaining():.0f} 秒后恢复）：{self._cooldown_reason}",
            )
        now = time.monotonic()
        if self._availability is not None and (now - self._availability_at) < self.availability_ttl:
            return self._availability
        result = await self._probe_availability()
        self._availability = result
        self._availability_at = now
        return result

    async def _probe_availability(self) -> tuple[bool, str]:
        """Run one availability probe. Subclasses that need a network call override."""
        return True, ""

    @abstractmethod
    async def _translate_batch(
        self, texts: list[str], source_lang: str, target_lang: str
    ) -> list[str]:
        """Translate a batch, returning one result per input text."""

    async def translate(self, texts: list[str], source_lang: str, target_lang: str) -> list[str]:
        """Translate texts, preserving order and list length.

        A throttling failure trips a short cooldown so the same upstream (and IP)
        is not hammered again until the window elapses.
        """
        if self.in_cooldown:
            raise TranslationError(
                f"该引擎请求过于频繁，已暂停 {self.cooldown_remaining():.0f} 秒："
                f"{self._cooldown_reason}"
            )
        try:
            results = await self._run(texts, source_lang, target_lang)
        except TranslationError as exc:
            self._note_failure(exc)
            raise
        self._note_success()
        return results

    async def _run(self, texts: list[str], source_lang: str, target_lang: str) -> list[str]:
        # Blank inputs never reach the network but must still occupy their slot.
        pending = [(i, t) for i, t in enumerate(texts) if t.strip()]
        results: list[str] = ["" for _ in texts]
        if not pending:
            return results

        semaphore = asyncio.Semaphore(self.max_concurrency)

        async def run_one(index: int, text: str) -> None:
            chunks = split_long_text(text, self.char_limit)
            async with semaphore:
                translated = await self._translate_batch(chunks, source_lang, target_lang)
            results[index] = " ".join(p for p in translated if p).strip()

        async def run_batch(items: list[tuple[int, str]]) -> None:
            texts_only = [t for _, t in items]
            async with semaphore:
                translated = await self._translate_batch(texts_only, source_lang, target_lang)
            for (index, _), value in zip(items, translated, strict=False):
                results[index] = value

        if self.batch_size > 1:
            batches = [
                pending[i : i + self.batch_size] for i in range(0, len(pending), self.batch_size)
            ]
            await asyncio.gather(*(run_batch(b) for b in batches))
        else:
            await asyncio.gather(*(run_one(i, t) for i, t in pending))
        return results

    @property
    def char_limit(self) -> int:
        return FREE_ENGINE_CHAR_LIMIT

    async def translate_one(self, text: str, source_lang: str, target_lang: str) -> str:
        return (await self.translate([text], source_lang, target_lang))[0]
