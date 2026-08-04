"""Mutable runtime settings.

The Settings page must be able to change the AI endpoint and default engine
without a restart, so those few values live here — persisted to a JSON file in
the data directory and layered on top of the immutable env-backed `Settings`.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from app.config import get_settings

logger = logging.getLogger(__name__)

# Keys the user may override at runtime; anything else stays env-only.
_OVERRIDABLE = frozenset(
    {
        "default_engine",
        "default_target_lang",
        "ai_base_url",
        "ai_api_key",
        "ai_model",
        "ai_extra_headers",
        "ai_auth_scheme",
    }
)


class RuntimeConfig:
    def __init__(self, path: Path) -> None:
        self._path = path
        self._overrides: dict[str, Any] = {}
        self._load()

    def _load(self) -> None:
        if not self._path.exists():
            return
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
            self._overrides = {k: v for k, v in data.items() if k in _OVERRIDABLE}
        except (OSError, json.JSONDecodeError) as exc:
            logger.warning("忽略无效的运行时配置 %s: %s", self._path, exc)

    def _save(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._path.write_text(
            json.dumps(self._overrides, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    def get(self, key: str) -> Any:
        """Runtime override if present, otherwise the env-backed default."""
        if key in self._overrides:
            return self._overrides[key]
        return getattr(get_settings(), key)

    def update(self, values: dict[str, Any]) -> None:
        for key, value in values.items():
            if key in _OVERRIDABLE and value is not None:
                self._overrides[key] = value
        self._save()

    # Convenience accessors used across the app.

    @property
    def default_engine(self) -> str:
        return self.get("default_engine")

    @property
    def default_target_lang(self) -> str:
        return self.get("default_target_lang")

    @property
    def ai_base_url(self) -> str:
        return str(self.get("ai_base_url")).rstrip("/")

    @property
    def ai_api_key(self) -> str:
        return self.get("ai_api_key") or ""

    @property
    def ai_model(self) -> str:
        return self.get("ai_model")

    @property
    def ai_translate_model(self) -> str:
        """Cheaper model for bulk paragraph translation; falls back to `ai_model`."""
        return get_settings().ai_translate_model or self.ai_model

    @property
    def ai_auth_scheme(self) -> str:
        return str(self.get("ai_auth_scheme") or "bearer").lower()

    @property
    def ai_extra_headers(self) -> dict[str, str]:
        """Parse the configured "Name: value" lines into a header mapping.

        Accepts newline- or pipe-separated pairs, since a single-line form is
        easier to pass through an environment variable.
        """
        raw = str(self.get("ai_extra_headers") or "")
        headers: dict[str, str] = {}
        for line in raw.replace("|", "\n").splitlines():
            name, separator, value = line.partition(":")
            if not separator:
                continue
            name, value = name.strip(), value.strip()
            if name and value:
                headers[name] = value
        return headers


_runtime: RuntimeConfig | None = None


def get_runtime_config() -> RuntimeConfig:
    global _runtime
    if _runtime is None:
        settings = get_settings()
        settings.ensure_dirs()
        _runtime = RuntimeConfig(settings.data_dir / "runtime.json")
    return _runtime
