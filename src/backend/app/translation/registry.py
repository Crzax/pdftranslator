"""Engine registry and the shared outbound HTTP client.

One `httpx.AsyncClient` is reused for the process so connections and Bing's
scraped cookies are pooled. Engines are instantiated once and looked up by name.
"""

from __future__ import annotations

import httpx

from app.config import get_settings
from app.translation.ai import AIClient, AIEngine
from app.translation.base import TranslationEngine, TranslationError
from app.translation.free import BingFreeEngine, GoogleFreeEngine, MyMemoryEngine
from app.user_config import get_user_config

_ENGINE_CLASSES: tuple[type[TranslationEngine], ...] = (
    GoogleFreeEngine,
    BingFreeEngine,
    MyMemoryEngine,
    AIEngine,
)

_client: httpx.AsyncClient | None = None
_engines: dict[str, TranslationEngine] = {}


def _build_client() -> httpx.AsyncClient:
    settings = get_settings()
    return httpx.AsyncClient(
        timeout=httpx.Timeout(30.0, connect=10.0),
        limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
        proxy=settings.proxy,
        follow_redirects=True,
    )


async def startup() -> None:
    global _client, _engines
    _client = _build_client()
    _engines = {cls.name: cls(_client) for cls in _ENGINE_CLASSES}


async def shutdown() -> None:
    global _client, _engines
    if _client is not None:
        await _client.aclose()
    _client, _engines = None, {}


def engine_names() -> list[str]:
    return list(_engines)


def get_engine(name: str | None = None) -> TranslationEngine:
    """Resolve an engine by name, falling back to the current user's default.

    Raises:
        TranslationError: the name is unknown.
    """
    resolved = (name or get_user_config().default_engine or "google").lower()
    engine = _engines.get(resolved)
    if engine is None:
        raise TranslationError(f"未知的翻译引擎 {resolved!r}，可用：{', '.join(_engines) or '无'}")
    return engine


def fallback_chain(primary: str | None = None) -> list[TranslationEngine]:
    """The chosen engine, followed by the other free engines as backups.

    A free engine can fail for reasons that have nothing to do with the request
    — rate limiting, a blocked egress IP, a scraped token going stale. Trying the
    next one beats failing a whole document. Engines currently in a throttle
    cooldown are skipped: the shared egress IP must not be hammered by repeated
    fallback requests, which is exactly what gets it blocked. The AI engine is
    never used as an implicit fallback: it costs money, so switching to it stays
    an explicit choice.
    """
    chosen = get_engine(primary)
    candidates = [chosen] if not chosen.in_cooldown else []
    if chosen.kind == "free":
        candidates += [
            engine
            for engine in _engines.values()
            if engine.kind == "free" and engine.name != chosen.name and not engine.in_cooldown
        ]
    return candidates


def get_ai_client() -> AIClient:
    """An OpenAI-compatible client. Config is read per-request from the
    current user via a contextvar, so one shared client serves all users."""
    if _client is None:
        raise TranslationError("HTTP 客户端尚未初始化")
    return AIClient(_client)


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
