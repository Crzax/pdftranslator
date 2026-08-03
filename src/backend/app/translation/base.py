"""Translation engine contract and shared helpers.

Every engine takes a list of texts and returns a list of the same length, so the
document pipeline can keep paragraphs aligned by position. Engines are stateless;
the HTTP client is shared and injected.
"""

from __future__ import annotations

import asyncio
import hashlib
import re
from abc import ABC, abstractmethod

import httpx

# Requests over this many characters get split before hitting a free engine.
FREE_ENGINE_CHAR_LIMIT = 1800
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?。！？；;])\s+")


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

    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client

    async def availability(self) -> tuple[bool, str]:
        """Whether the engine can be used right now, plus a human-readable reason."""
        return True, ""

    @abstractmethod
    async def _translate_batch(
        self, texts: list[str], source_lang: str, target_lang: str
    ) -> list[str]:
        """Translate a batch, returning one result per input text."""

    async def translate(self, texts: list[str], source_lang: str, target_lang: str) -> list[str]:
        """Translate texts, preserving order and list length."""
        if not texts:
            return []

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
