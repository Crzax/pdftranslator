"""Per-request user config, carried on a context variable.

AI settings and engine defaults were once global (env + runtime.json). With
multi-user they belong to the logged-in account, so they are stored on the User
row and exposed here per-request. The env-backed `Settings` still supplies the
immutable defaults and the proxy.

A contextvar is used instead of threading a config object through every call
site. `asyncio.create_task` copies the current context, so background document
translation jobs started inside a request see the caller's settings too.
"""

from __future__ import annotations

from contextvars import ContextVar

from app.config import get_settings
from app.models import User

_current: ContextVar[UserConfig | None] = ContextVar("current_user_config", default=None)


class UserConfig:
    """Read-only view of one user's mutable settings."""

    def __init__(self, user: User | None) -> None:
        self._user = user

    def _value(self, attr: str) -> str:
        if self._user is not None:
            value = getattr(self._user, attr)
            if value:
                return str(value)
        return str(getattr(get_settings(), attr))

    @property
    def default_engine(self) -> str:
        return self._value("default_engine").lower()

    @property
    def default_target_lang(self) -> str:
        return self._value("default_target_lang")

    @property
    def ai_base_url(self) -> str:
        return str(self._value("ai_base_url")).rstrip("/")

    @property
    def ai_api_key(self) -> str:
        return self._value("ai_api_key")

    @property
    def ai_model(self) -> str:
        return self._value("ai_model")

    @property
    def ai_translate_model(self) -> str:
        """Cheaper model for bulk translation; falls back to `ai_model`."""
        if self._user is not None and self._user.ai_translate_model:
            return self._user.ai_translate_model
        return get_settings().ai_translate_model or self.ai_model

    @property
    def ai_auth_scheme(self) -> str:
        return self._value("ai_auth_scheme").lower()

    @property
    def ai_extra_headers_raw(self) -> str:
        """The raw "Name: value" lines, for echo-back in the settings UI."""
        return self._value("ai_extra_headers")

    @property
    def ai_extra_headers(self) -> dict[str, str]:
        """Parse "Name: value" lines (newline- or pipe-separated) into a mapping."""
        headers: dict[str, str] = {}
        for line in self.ai_extra_headers_raw.replace("|", "\n").splitlines():
            name, separator, value = line.partition(":")
            if not separator:
                continue
            name, value = name.strip(), value.strip()
            if name and value:
                headers[name] = value
        return headers


def set_user_config(user: User | None) -> None:
    _current.set(UserConfig(user))


def get_user_config() -> UserConfig:
    current = _current.get()
    if current is None:
        # Outside a request (tests, health checks) fall back to env-only defaults.
        return UserConfig(None)
    return current
