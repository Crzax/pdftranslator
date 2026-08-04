"""Translation engines: pluggable free and AI backends."""

from app.translation.base import TranslationEngine, TranslationError, cache_key, split_long_text
from app.translation.registry import (
    describe_engines,
    engine_names,
    fallback_chain,
    get_ai_client,
    get_engine,
    get_http_client,
    shutdown,
    startup,
)

__all__ = [
    "TranslationEngine",
    "TranslationError",
    "cache_key",
    "describe_engines",
    "engine_names",
    "fallback_chain",
    "get_ai_client",
    "get_engine",
    "get_http_client",
    "shutdown",
    "split_long_text",
    "startup",
]
