"""Per-request user config, carried on a context variable.

AI settings and engine defaults were once global (env + runtime.json). With
multi-user they belong to the logged-in account, so they are stored on the User
row and exposed here per-request. The env-backed `Settings` still supplies the
immutable engine defaults and the proxy — but **no AI endpoint**.

Isolation rule: when the user opts into the shared global config, **all** AI
fields come from it wholesale (own values are ignored); otherwise the account
uses only its own values. The global config's details are never exposed to the
user; the settings UI only shows a "use global AI" toggle. Engine defaults
(free engines) are safe to inherit for everyone.

A contextvar is used instead of threading a config object through every call
site. `asyncio.create_task` copies the current context, so background document
translation jobs started inside a request see the caller's settings too.
"""

from __future__ import annotations

from contextvars import ContextVar

from app.config import get_settings
from app.models import GlobalConfig, User

_current: ContextVar[UserConfig | None] = ContextVar("current_user_config", default=None)


class UserConfig:
    """Read-only view of one user's mutable settings."""

    def __init__(self, user: User | None, global_config: GlobalConfig | None = None) -> None:
        self._user = user
        self._global = global_config

    def _value(self, attr: str) -> str:
        if self._user is not None:
            own = getattr(self._user, attr)
            if own:
                return str(own)
        return str(getattr(get_settings(), attr))

    def _ai_value(self, attr: str) -> str:
        """AI fields: the shared global config when opted in, else the account's own.

        Opting into the global config means *use it wholesale* — a user who flips
        the toggle wants the admin's endpoint, model and headers, not a field-by-
        field merge. Per-field merging is what bit us: the user's own
        `ai_auth_scheme` defaults to the truthy "bearer", which shadowed the
        global "none" and made the endpoint look unconfigured.

        Never falls back to env.
        """
        if self._user is None:
            return ""  # no env AI fallback
        # Admins always have access to the shared global config; regular users
        # only after an admin grants it. Either way the opt-in must be on.
        allowed = getattr(self._user, "role", "user") == "admin" or getattr(
            self._user, "allow_global_ai", False
        )
        if allowed and getattr(self._user, "use_global_ai", False) and self._global is not None:
            shared = getattr(self._global, attr)
            if shared:
                return str(shared)
        return str(getattr(self._user, attr))

    @property
    def default_engine(self) -> str:
        return self._value("default_engine").lower()

    @property
    def default_target_lang(self) -> str:
        return self._value("default_target_lang")

    @property
    def ai_base_url(self) -> str:
        return self._ai_value("ai_base_url").rstrip("/")

    @property
    def ai_api_key(self) -> str:
        return self._ai_value("ai_api_key")

    @property
    def ai_model(self) -> str:
        return self._ai_value("ai_model")

    @property
    def ai_translate_model(self) -> str:
        """Cheaper model for bulk translation; falls back to `ai_model`."""
        value = self._ai_value("ai_translate_model")
        return value or self.ai_model

    @property
    def ai_auth_scheme(self) -> str:
        return self._ai_value("ai_auth_scheme").lower()

    @property
    def ai_extra_headers_raw(self) -> str:
        """The raw "Name: value" lines, for echo-back in the settings UI."""
        return self._ai_value("ai_extra_headers")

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

    @property
    def registration_open(self) -> bool:
        """Whether new sign-ups are allowed (admin-controlled)."""
        return self._global.registration_open if self._global is not None else True


def set_user_config(user: User | None, global_config: GlobalConfig | None = None) -> None:
    _current.set(UserConfig(user, global_config))


def get_user_config() -> UserConfig:
    current = _current.get()
    if current is None:
        # Outside a request (tests, health checks) fall back to env-only defaults.
        return UserConfig(None)
    return current
