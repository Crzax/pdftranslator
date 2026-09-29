"""ORM models.

Layout mirrors the four product areas:
  Document / Block / Translation  -> library + full-text translation
  VocabularyEntry                 -> word book
  ChatMessage / DocumentSummary   -> AI assistant

Every user-owned row carries a `user_id`; sub-tables (Block, BlockTranslation,
DocumentSummary, ChatMessage) scope through their Document.
"""

from datetime import UTC, datetime

from sqlalchemy import (
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


def _now() -> datetime:
    return datetime.now(UTC)


class Base(DeclarativeBase):
    pass


class TimestampMixin:
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_now, onupdate=_now
    )


class User(TimestampMixin, Base):
    """A registered account. Owns its documents, word book and AI config."""

    __tablename__ = "users"

    id: Mapped[int] = mapped_column(primary_key=True)
    username: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(128))
    # "admin" | "user". Only admins may read/write the global configuration.
    role: Mapped[str] = mapped_column(String(16), default="user")
    # Disabled accounts cannot log in.
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    # Contact & verification. email may be empty for legacy/self-signup accounts.
    email: Mapped[str] = mapped_column(String(255), default="")
    email_verified: Mapped[bool] = mapped_column(Boolean, default=False)

    # Granting + choosing the shared global AI config. allow_global_ai is set by
    # an admin; use_global_ai is the user's own toggle in the settings page.
    allow_global_ai: Mapped[bool] = mapped_column(Boolean, default=False)
    use_global_ai: Mapped[bool] = mapped_column(Boolean, default=False)

    # Per-user defaults & AI endpoint. Blank means "not configured"; a user who
    # is allowed to (and chooses to) use the shared global config falls back to it.
    default_engine: Mapped[str] = mapped_column(String(32), default="")
    default_target_lang: Mapped[str] = mapped_column(String(16), default="")
    ai_base_url: Mapped[str] = mapped_column(String(512), default="")
    ai_api_key: Mapped[str] = mapped_column(String(512), default="")
    ai_model: Mapped[str] = mapped_column(String(128), default="")
    ai_translate_model: Mapped[str] = mapped_column(String(128), default="")
    ai_extra_headers: Mapped[str] = mapped_column(Text, default="")
    ai_auth_scheme: Mapped[str] = mapped_column(String(16), default="bearer")

    # `passive_deletes=True` defers the cascade to the DB's ON DELETE CASCADE;
    # without it the ORM "helpfully" SET NULLs the children's user_id first,
    # which the NOT NULL constraint rejects — deleting a user 500s.
    documents: Mapped[list["Document"]] = relationship(
        back_populates="owner", cascade="all, delete-orphan", passive_deletes=True
    )
    vocabulary: Mapped[list["VocabularyEntry"]] = relationship(
        back_populates="owner", cascade="all, delete-orphan", passive_deletes=True
    )


class GlobalConfig(Base):
    """Singleton row (id=1) of administrator-controlled global settings.

    Registration switch and the AI defaults that admins may edit at runtime,
    equivalent to editing `.env`. Regular users never inherit these AI values —
    they must configure their own account.
    """

    __tablename__ = "global_config"

    id: Mapped[int] = mapped_column(primary_key=True, default=1)
    # When false, the register endpoint refuses new sign-ups.
    registration_open: Mapped[bool] = mapped_column(Boolean, default=True)

    default_engine: Mapped[str] = mapped_column(String(32), default="google")
    default_target_lang: Mapped[str] = mapped_column(String(16), default="zh-CN")
    ai_base_url: Mapped[str] = mapped_column(String(512), default="")
    ai_api_key: Mapped[str] = mapped_column(String(512), default="")
    ai_model: Mapped[str] = mapped_column(String(128), default="")
    ai_translate_model: Mapped[str] = mapped_column(String(128), default="")
    ai_extra_headers: Mapped[str] = mapped_column(Text, default="")
    ai_auth_scheme: Mapped[str] = mapped_column(String(16), default="bearer")


class EmailCode(Base):
    """One-time email verification code (registration / account binding)."""

    __tablename__ = "email_codes"

    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(String(255), index=True)
    # Purpose distinguishes signup verification from other flows.
    purpose: Mapped[str] = mapped_column(String(16))  # "signup" | "bind"
    code_hash: Mapped[str] = mapped_column(String(128))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class HumanChallenge(Base):
    """A single-use arithmetic human-check.

    The server issues a challenge ("a + b"), stores only the answer's hash, and
    verifies it before sending a verification email or registering. Answering
    needs a real human; scripts that call the API directly cannot read the hash,
    so they cannot mint a valid challenge. Used to gate `/request-code` (the
    endpoint that would otherwise let a script fire emails at arbitrary
    addresses).
    """

    __tablename__ = "human_challenges"

    id: Mapped[int] = mapped_column(primary_key=True)
    answer_hash: Mapped[str] = mapped_column(String(128))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class PasswordReset(Base):
    """Single-use token for resetting a forgotten password by email."""

    __tablename__ = "password_resets"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    token_hash: Mapped[str] = mapped_column(String(128), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class Document(TimestampMixin, Base):
    """A PDF in the library."""

    __tablename__ = "documents"
    __table_args__ = (Index("ix_documents_user_sha", "user_id", "sha256"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    title: Mapped[str] = mapped_column(String(512))
    filename: Mapped[str] = mapped_column(String(512))
    # Path relative to settings.uploads_dir, keeping the DB portable across hosts.
    stored_name: Mapped[str] = mapped_column(String(128), index=True)
    file_size: Mapped[int] = mapped_column(Integer, default=0)
    sha256: Mapped[str] = mapped_column(String(64), index=True)
    page_count: Mapped[int] = mapped_column(Integer, default=0)
    author: Mapped[str | None] = mapped_column(String(512), nullable=True)

    # "pending" | "parsing" | "ready" | "failed" — parsing of the PDF structure.
    parse_status: Mapped[str] = mapped_column(String(16), default="pending")
    parse_error: Mapped[str | None] = mapped_column(Text, nullable=True)

    # Progress of the most recent full-text translation job.
    # "none" | "queued" | "running" | "done" | "failed"
    translate_status: Mapped[str] = mapped_column(String(16), default="none")
    translated_blocks: Mapped[int] = mapped_column(Integer, default=0)
    translate_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    translate_engine: Mapped[str | None] = mapped_column(String(32), nullable=True)
    target_lang: Mapped[str | None] = mapped_column(String(16), nullable=True)

    last_read_page: Mapped[int] = mapped_column(Integer, default=1)
    last_opened_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    blocks: Mapped[list["Block"]] = relationship(
        back_populates="document", cascade="all, delete-orphan", passive_deletes=True
    )
    owner: Mapped[User] = relationship(back_populates="documents")

    @property
    def block_count(self) -> int:
        return len(self.blocks)


class Block(Base):
    """A paragraph-level text block extracted from a page.

    Coordinates are normalised to 0..1 against page width/height so the frontend
    can overlay them at any zoom level without re-querying.
    """

    __tablename__ = "blocks"
    __table_args__ = (
        UniqueConstraint("document_id", "page", "index", name="uq_block_position"),
        Index("ix_blocks_doc_page", "document_id", "page"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    document_id: Mapped[int] = mapped_column(
        ForeignKey("documents.id", ondelete="CASCADE"), index=True
    )
    page: Mapped[int] = mapped_column(Integer)  # 1-based
    index: Mapped[int] = mapped_column(Integer)  # reading order within the page
    text: Mapped[str] = mapped_column(Text)
    # "heading" | "paragraph" | "caption" | "formula" | "reference"
    kind: Mapped[str] = mapped_column(String(16), default="paragraph")
    x0: Mapped[float] = mapped_column(Float)
    y0: Mapped[float] = mapped_column(Float)
    x1: Mapped[float] = mapped_column(Float)
    y1: Mapped[float] = mapped_column(Float)
    font_size: Mapped[float] = mapped_column(Float, default=0.0)
    char_count: Mapped[int] = mapped_column(Integer, default=0)

    document: Mapped[Document] = relationship(back_populates="blocks")
    translations: Mapped[list["BlockTranslation"]] = relationship(
        back_populates="block", cascade="all, delete-orphan", passive_deletes=True
    )


class BlockTranslation(Base):
    """Translated text for one block under one (engine, target language) pair."""

    __tablename__ = "block_translations"
    __table_args__ = (
        UniqueConstraint("block_id", "engine", "target_lang", name="uq_block_translation"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    block_id: Mapped[int] = mapped_column(ForeignKey("blocks.id", ondelete="CASCADE"), index=True)
    engine: Mapped[str] = mapped_column(String(32))
    target_lang: Mapped[str] = mapped_column(String(16))
    text: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)

    block: Mapped[Block] = relationship(back_populates="translations")


class TranslationCache(Base):
    """Content-addressed cache for arbitrary snippets (selection translation).

    Keyed by a hash of (text, engine, source_lang, target_lang) so repeated
    lookups of the same phrase never hit the network twice.
    """

    __tablename__ = "translation_cache"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    source_text: Mapped[str] = mapped_column(Text)
    translated_text: Mapped[str] = mapped_column(Text)
    engine: Mapped[str] = mapped_column(String(32))
    source_lang: Mapped[str] = mapped_column(String(16))
    target_lang: Mapped[str] = mapped_column(String(16))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class VocabularyEntry(TimestampMixin, Base):
    """A saved word, with the sentence and document it was captured from."""

    __tablename__ = "vocabulary"
    __table_args__ = (UniqueConstraint("user_id", "word", name="uq_vocab_user_word"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    word: Mapped[str] = mapped_column(String(128), index=True)
    lemma: Mapped[str | None] = mapped_column(String(128), nullable=True)
    translation: Mapped[str] = mapped_column(Text, default="")
    phonetic: Mapped[str | None] = mapped_column(String(128), nullable=True)
    # JSON string: [{"pos": "noun", "meaning": "...", "examples": [...]}, ...]
    definitions: Mapped[str] = mapped_column(Text, default="[]")
    # The sentence in which the word was highlighted.
    context: Mapped[str] = mapped_column(Text, default="")
    note: Mapped[str] = mapped_column(Text, default="")

    document_id: Mapped[int | None] = mapped_column(
        ForeignKey("documents.id", ondelete="SET NULL"), nullable=True, index=True
    )
    document_title: Mapped[str | None] = mapped_column(String(512), nullable=True)
    page: Mapped[int | None] = mapped_column(Integer, nullable=True)

    # Spaced-repetition bookkeeping.
    review_count: Mapped[int] = mapped_column(Integer, default=0)
    familiarity: Mapped[int] = mapped_column(Integer, default=0)  # 0..5
    last_reviewed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )

    owner: Mapped[User] = relationship(back_populates="vocabulary")


class DocumentSummary(Base):
    """Cached whole-document summary used to ground assistant answers."""

    __tablename__ = "document_summaries"

    document_id: Mapped[int] = mapped_column(
        ForeignKey("documents.id", ondelete="CASCADE"), primary_key=True
    )
    summary: Mapped[str] = mapped_column(Text)
    model: Mapped[str] = mapped_column(String(64), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class ChatMessage(Base):
    """One turn of an assistant conversation about a document."""

    __tablename__ = "chat_messages"
    __table_args__ = (Index("ix_chat_doc_created", "document_id", "id"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    document_id: Mapped[int] = mapped_column(
        ForeignKey("documents.id", ondelete="CASCADE"), index=True
    )
    role: Mapped[str] = mapped_column(String(16))  # "user" | "assistant"
    content: Mapped[str] = mapped_column(Text)
    # A reasoning model's chain-of-thought, kept separate from the answer so the
    # UI can re-render a collapsed thinking block after a history reload.
    reasoning: Mapped[str] = mapped_column(Text, default="")
    # Optional image (base64 data URL) attached to a user turn. Assistant turns
    # never carry images; the column is left empty for them.
    image: Mapped[str] = mapped_column(Text, default="")
    # JSON string: page/block references backing the answer.
    citations: Mapped[str] = mapped_column(Text, default="[]")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class DocumentAnnotation(Base):
    """A user highlight or note pinned to a page range in a document.

    Geometry is page-normalized (0..1 from the top-left): `rects` holds one box
    per selected line; `x0`/`y0`/`x1`/`y1` is their union (the only geometry of
    rows created before `rects` existed). `text` is the selected quote.
    """

    __tablename__ = "document_annotations"
    __table_args__ = (Index("ix_annotations_doc_page", "document_id", "page"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    document_id: Mapped[int] = mapped_column(
        ForeignKey("documents.id", ondelete="CASCADE"), index=True
    )
    page: Mapped[int] = mapped_column(Integer)
    # "highlight" or "note": same model because both sit on a page rect;
    # a note carries a non-empty `note` text in addition to the highlight.
    kind: Mapped[str] = mapped_column(String(16), default="highlight")
    color: Mapped[str] = mapped_column(String(16), default="yellow")
    x0: Mapped[float] = mapped_column(Float, default=0.0)
    y0: Mapped[float] = mapped_column(Float, default=0.0)
    x1: Mapped[float] = mapped_column(Float, default=0.0)
    y1: Mapped[float] = mapped_column(Float, default=0.0)
    # JSON list of [x0, y0, x1, y1] line boxes.
    rects: Mapped[str] = mapped_column(Text, default="[]")
    text: Mapped[str] = mapped_column(Text, default="")
    note: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_now, onupdate=_now
    )
