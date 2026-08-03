"""Engine registry and the shared outbound HTTP client.

One `httpx.AsyncClient` is reused for the process so connections and Bing's
scraped cookies are pooled. Engines are instantiated once and looked up by name.
"""

from __future__ import annotations

import httpx

from app.config import get_settings
from app.runtime_config import get_runtime_config
from app.translation.ai import AIClient, AIEngine
from app.translation.base import TranslationEngine, TranslationError
from app.translation.free import BingFreeEngine, GoogleFreeEngine, MyMemoryEngine

_ENGINE_CLASSES: tuple[type[TranslationEngine], ...] = (
    GoogleFreeEngine,
    BingFreeEngine,
    MyMemoryEngine,
    AIEngine,
)

_client: httpx.AsyncClient | None = None
_engines: dict[str, TranslationEngine] = {}
_ai_client: AIClient | None = None


def _build_client() -> httpx.AsyncClient:
    settings = get_settings()
    return httpx.AsyncClient(
        timeout=httpx.Timeout(30.0, connect=10.0),
        limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
        proxy=settings.proxy,
        follow_redirects=True,
    )


async def startup() -> None:
    global _client, _engines, _ai_client
    _client = _build_client()
    _engines = {cls.name: cls(_client) for cls in _ENGINE_CLASSES}
    _ai_client = AIClient(_client)


async def shutdown() -> None:
    global _client, _engines, _ai_client
    if _client is not None:
        await _client.aclose()
    _client, _engines, _ai_client = None, {}, None


def engine_names() -> list[str]:
    return list(_engines)


def get_engine(name: str | None = None) -> TranslationEngine:
    """Resolve an engine by name, falling back to the configured default.

    Raises:
        TranslationError: the name is unknown.
    """
    resolved = (name or get_runtime_config().default_engine or "google").lower()
    engine = _engines.get(resolved)
    if engine is None:
        raise TranslationError(f"未知的翻译引擎 {resolved!r}，可用：{', '.join(_engines) or '无'}")
    return engine


def get_ai_client() -> AIClient:
    if _ai_client is None:
        raise TranslationError("AI 客户端尚未初始化")
    return _ai_client


def get_http_client() -> httpx.AsyncClient:
    """The shared outbound client, reused by non-engine callers (e.g. dictionary)."""
    if _client is None:
        raise TranslationError("HTTP 客户端尚未初始化")
    return _client


async def describe_engines() -> list[dict[str, object]]:
    """Engine metadata for the settings UI, including a live availability probe."""
    out: list[dict[str, object]] = []
    for engine in _engines.values():
        available, detail = await engine.availability()
        out.append(
            {
                "name": engine.name,
                "label": engine.label,
                "kind": engine.kind,
                "available": available,
                "detail": detail,
            }
        )
    return out
