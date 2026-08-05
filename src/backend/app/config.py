"""Application settings, sourced from environment variables / `.env`."""

from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    data_dir: Path = Path("./data")
    max_upload_mb: int = 100

    default_engine: str = "google"
    default_source_lang: str = "auto"
    default_target_lang: str = "zh-CN"
    translate_concurrency: int = 6

    ai_base_url: str = "https://api.openai.com/v1"
    ai_api_key: str = ""
    ai_model: str = "gpt-4o-mini"
    ai_translate_model: str = ""
    # Extra headers for gateways that need more than a bearer token, as
    # "Name: value" pairs separated by newlines or "|".
    ai_extra_headers: str = ""
    # Some gateways authenticate purely by custom headers; then no bearer token
    # should be sent at all.
    ai_auth_scheme: str = "bearer"  # "bearer" | "none"

    # Secret used to sign session cookies. When unset, a value is generated and
    # persisted in `DATA_DIR/secret.key` so sessions survive restarts.
    auth_secret: str = ""

    # The bootstrap admin account. Logging in with these credentials promotes
    # the matching user to admin (or creates it on first login).
    admin_username: str = ""
    admin_password: str = ""

    http_proxy: str = ""
    https_proxy: str = ""

    # Bootstrap administrator: logging in with these promotes (or creates) the
    # account to admin, which unlocks the /api/admin endpoints.
    admin_username: str = ""
    admin_password: str = ""

    # Outbound email (registration verification codes, password reset).
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_secure: bool = False  # STARTTLS when False, implicit TLS when True
    smtp_user: str = ""
    smtp_pass: str = ""
    smtp_name: str = ""  # "From" display name
    smtp_from: str = ""  # falls back to smtp_user when empty
    # QQ and other providers use a private CA; disable strict verification by
    # default so STARTTLS still works out of the box.
    smtp_tls_reject_unauth: bool = False

    # Public origin of the site, e.g. https://reader.example.com. When set it is
    # used to build absolute links in emails (password reset), to mark the
    # session cookie Secure when it is https, and to allowlist the Host header.
    public_url: str = ""

    cors_origins: str = "*"
    log_level: str = "INFO"

    @property
    def uploads_dir(self) -> Path:
        return self.data_dir / "uploads"

    @property
    def database_url(self) -> str:
        return f"sqlite+aiosqlite:///{(self.data_dir / 'library.db').as_posix()}"

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def public_origin(self) -> str:
        """PUBLIC_URL with the trailing slash stripped, or '' when unset."""
        return self.public_url.strip().rstrip("/")

    @property
    def cookie_secure(self) -> bool:
        """Mark the session cookie Secure when serving over the public https URL."""
        return self.public_origin.startswith("https://")

    @property
    def allowed_hosts(self) -> list[str]:
        """Hosts accepted by the Host-header check (from PUBLIC_URL or empty)."""
        if not self.public_origin:
            return []
        from urllib.parse import urlparse

        netloc = urlparse(self.public_origin).netloc  # host[:port]
        return [netloc]

    @property
    def proxy(self) -> str | None:
        """Proxy URL for outbound engine calls, or None when direct."""
        return self.https_proxy or self.http_proxy or None

    def ensure_dirs(self) -> None:
        self.uploads_dir.mkdir(parents=True, exist_ok=True)


@lru_cache
def get_settings() -> Settings:
    return Settings()
