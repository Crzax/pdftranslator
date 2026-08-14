"""Pydantic request/response schemas."""

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, field_validator


class ORMModel(BaseModel):
    model_config = ConfigDict(from_attributes=True)


# --- Library ---------------------------------------------------------------


class DocumentSummaryOut(ORMModel):
    id: int
    title: str
    filename: str
    file_size: int
    page_count: int
    author: str | None
    parse_status: str
    parse_error: str | None
    translate_status: str
    translated_blocks: int
    translate_error: str | None
    translate_engine: str | None
    target_lang: str | None
    last_read_page: int
    last_opened_at: datetime | None
    created_at: datetime


class DocumentDetailOut(DocumentSummaryOut):
    block_total: int = 0


class DocumentUpdateIn(BaseModel):
    title: str | None = Field(default=None, max_length=512)
    last_read_page: int | None = Field(default=None, ge=1)


# --- Blocks & translation --------------------------------------------------


class BlockOut(ORMModel):
    id: int
    page: int
    index: int
    text: str
    kind: str
    x0: float
    y0: float
    x1: float
    y1: float
    translation: str | None = None


class PageBlocksOut(BaseModel):
    document_id: int
    page: int
    blocks: list[BlockOut]


class TranslateDocumentIn(BaseModel):
    engine: str | None = None
    source_lang: str | None = None
    target_lang: str | None = None
    # Re-translate blocks that already have a cached translation.
    force: bool = False


class TranslateBlockIn(BaseModel):
    """Translate one paragraph on demand."""

    engine: str | None = None
    source_lang: str | None = None
    target_lang: str | None = None
    force: bool = False


class TranslateJobOut(BaseModel):
    document_id: int
    status: str
    translated_blocks: int
    block_total: int
    engine: str | None = None
    target_lang: str | None = None
    error: str | None = None


class TranslateTextIn(BaseModel):
    text: str = Field(min_length=1, max_length=20_000)
    engine: str | None = None
    source_lang: str | None = None
    target_lang: str | None = None

    @field_validator("text")
    @classmethod
    def _reject_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("待翻译文本不能为空")
        return value


class TranslateTextOut(BaseModel):
    source_text: str
    translated_text: str
    engine: str
    source_lang: str
    target_lang: str
    cached: bool = False


class EngineOut(BaseModel):
    name: str
    label: str
    kind: str  # "free" | "ai"
    available: bool
    detail: str = ""


# --- Dictionary & vocabulary ----------------------------------------------


class DefinitionOut(BaseModel):
    pos: str = ""
    meaning: str = ""
    examples: list[str] = Field(default_factory=list)


class LookupOut(BaseModel):
    word: str
    phonetic: str | None = None
    translation: str = ""
    definitions: list[DefinitionOut] = Field(default_factory=list)
    source: str = ""
    saved: bool = False


class VocabularyCreateIn(BaseModel):
    word: str = Field(min_length=1, max_length=128)
    translation: str = ""
    phonetic: str | None = None
    definitions: list[DefinitionOut] = Field(default_factory=list)
    context: str = ""
    note: str = ""
    document_id: int | None = None
    page: int | None = Field(default=None, ge=1)


class VocabularyUpdateIn(BaseModel):
    translation: str | None = None
    note: str | None = None
    familiarity: int | None = Field(default=None, ge=0, le=5)
    mark_reviewed: bool = False


class VocabularyOut(ORMModel):
    id: int
    word: str
    translation: str
    phonetic: str | None
    definitions: list[DefinitionOut]
    context: str
    note: str
    document_id: int | None
    document_title: str | None
    page: int | None
    review_count: int
    familiarity: int
    last_reviewed_at: datetime | None
    created_at: datetime


# --- Assistant -------------------------------------------------------------


class CitationOut(BaseModel):
    block_id: int
    page: int
    snippet: str


class AskIn(BaseModel):
    question: str = Field(min_length=1, max_length=4_000)
    # Number of retrieved paragraphs to ground the answer on.
    top_k: int = Field(default=6, ge=1, le=20)
    # Optional images as base64 data URLs, sent to a vision-capable model.
    # Pure-text models reject them; the upstream error is surfaced as-is so the
    # user knows to switch models. `images` is the current field; `image` keeps
    # backwards compatibility with older clients that sent a single image.
    images: list[str] = Field(default_factory=list, max_length=10)
    image: str | None = Field(default=None, max_length=15_000_000)


class ChatMessageOut(ORMModel):
    id: int
    role: str
    content: str
    reasoning: str = ""
    images: list[str] = []
    citations: list[CitationOut]
    created_at: datetime


class SummaryOut(BaseModel):
    document_id: int
    summary: str
    model: str
    cached: bool = False


# --- Settings --------------------------------------------------------------


class SettingsOut(BaseModel):
    default_engine: str
    default_target_lang: str
    ai_base_url: str
    ai_model: str
    ai_key_set: bool
    # "Name: value" lines for gateways needing custom headers.
    ai_extra_headers: str = ""
    ai_auth_scheme: str = "bearer"
    proxy: str | None = None
    # Whether the admin granted this account the shared global AI config.
    allow_global_ai: bool = False
    # Whether the account currently opts into the shared global AI config.
    use_global_ai: bool = False


class SettingsUpdateIn(BaseModel):
    default_engine: str | None = None
    default_target_lang: str | None = None
    ai_base_url: str | None = None
    ai_api_key: str | None = None
    ai_model: str | None = None
    ai_extra_headers: str | None = Field(default=None, max_length=4_000)
    ai_auth_scheme: str | None = Field(default=None, pattern="^(bearer|none)$")
    use_global_ai: bool | None = None
