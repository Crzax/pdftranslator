"""Word lookup and the vocabulary book.

Definitions come from the free dictionaryapi.dev (English headwords, with
phonetics and real example sentences), and the Chinese gloss from the configured
translation engine. When the dictionary has no entry — inflected forms, technical
jargon — the AI engine fills in, if configured.
"""

from __future__ import annotations

import json
import logging
import re

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Document, VocabularyEntry
from app.schemas import DefinitionOut, VocabularyCreateIn
from app.services import translator
from app.translation import TranslationError, get_ai_client

logger = logging.getLogger(__name__)

_DICT_URL = "https://api.dictionaryapi.dev/api/v2/entries/en/{word}"
_WORD = re.compile(r"^[A-Za-z][A-Za-z'’-]{0,63}$")
_MAX_DEFINITIONS = 4
_MAX_EXAMPLES = 2

# Common suffixes, longest first, for a cheap lemma guess when the dictionary
# has no entry for the inflected form the user highlighted.
_SUFFIX_RULES: tuple[tuple[str, str], ...] = (
    ("ies", "y"),
    ("ied", "y"),
    ("ing", ""),
    ("es", ""),
    ("ed", ""),
    ("s", ""),
)


class VocabularyError(RuntimeError):
    """The word could not be looked up or saved."""


def is_single_word(text: str) -> bool:
    return bool(_WORD.match(text.strip()))


def candidate_lemmas(word: str) -> list[str]:
    """Plausible base forms of an inflected word, most likely first."""
    lower = word.lower()
    out: list[str] = []
    for suffix, replacement in _SUFFIX_RULES:
        if not lower.endswith(suffix) or len(lower) - len(suffix) < 2:
            continue
        stem = lower[: -len(suffix)] + replacement
        for guess in (stem, f"{stem}e", stem[:-1] if len(stem) > 3 else stem):
            if guess and guess != lower and guess not in out:
                out.append(guess)
    return out[:4]


async def _fetch_dictionary(
    client: httpx.AsyncClient, word: str
) -> tuple[str | None, list[DefinitionOut]]:
    """Query dictionaryapi.dev. Returns (phonetic, definitions); empty on miss."""
    try:
        response = await client.get(_DICT_URL.format(word=word), timeout=15.0)
    except httpx.HTTPError as exc:
        logger.info("词典查询失败 %s: %s", word, exc)
        return None, []
    if response.status_code == 404:
        return None, []
    if response.status_code >= 400:
        logger.info("词典返回 HTTP %s for %s", response.status_code, word)
        return None, []

    try:
        payload = response.json()
    except json.JSONDecodeError:
        return None, []
    if not isinstance(payload, list) or not payload:
        return None, []

    entry = payload[0]
    phonetic = entry.get("phonetic") or next(
        (p.get("text") for p in entry.get("phonetics", []) if p.get("text")), None
    )

    definitions: list[DefinitionOut] = []
    for meaning in entry.get("meanings", []):
        pos = meaning.get("partOfSpeech", "")
        for item in meaning.get("definitions", []):
            text = (item.get("definition") or "").strip()
            if not text:
                continue
            examples = [item["example"].strip()] if item.get("example") else []
            definitions.append(DefinitionOut(pos=pos, meaning=text, examples=examples))
            if len(definitions) >= _MAX_DEFINITIONS:
                return phonetic, definitions
    return phonetic, definitions


async def _ai_definitions(word: str, context: str, target_lang: str) -> list[DefinitionOut]:
    """Ask the LLM for a gloss when the dictionary has nothing."""
    ai = get_ai_client()
    if not ai.is_configured():
        return []

    hint = f"\n该词出现在句子中：{context.strip()}" if context.strip() else ""
    prompt = (
        f"解释英文单词或短语 {word!r}。{hint}\n"
        "严格输出 JSON，不要任何额外文本，格式：\n"
        '{"phonetic": "音标或空字符串", "definitions": '
        '[{"pos": "词性", "meaning": "中文释义", "examples": ["英文例句"]}]}\n'
        "最多 3 条释义，每条最多 1 个例句。"
    )
    try:
        raw = await ai.complete(
            [{"role": "user", "content": prompt}], temperature=0.2, max_tokens=2000
        )
    except TranslationError as exc:
        logger.info("AI 释义失败 %s: %s", word, exc)
        return []

    data = _extract_json(raw)
    if not data:
        return []
    out: list[DefinitionOut] = []
    for item in data.get("definitions", [])[:3]:
        if not isinstance(item, dict):
            continue
        meaning = str(item.get("meaning", "")).strip()
        if not meaning:
            continue
        examples = [str(e).strip() for e in (item.get("examples") or [])[:_MAX_EXAMPLES]]
        out.append(
            DefinitionOut(pos=str(item.get("pos", "")).strip(), meaning=meaning, examples=examples)
        )
    return out


def _extract_json(raw: str) -> dict | None:
    """Pull a JSON object out of a model reply that may be fenced or chatty."""
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.MULTILINE).strip()
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end <= start:
        return None
    try:
        data = json.loads(text[start : end + 1])
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None


async def lookup(
    session: AsyncSession,
    client: httpx.AsyncClient,
    user_id: int,
    word: str,
    context: str = "",
    engine: str | None = None,
    target_lang: str | None = None,
) -> dict[str, object]:
    """Look up a word: phonetics, definitions with examples, and a gloss."""
    word = word.strip()
    if not word:
        raise VocabularyError("查询内容为空")

    _, _, target_lang = translator.resolve_options(engine, None, target_lang)
    phonetic: str | None = None
    definitions: list[DefinitionOut] = []
    source = ""

    if is_single_word(word):
        phonetic, definitions = await _fetch_dictionary(client, word.lower())
        if definitions:
            source = "dictionaryapi"
        else:
            # "modeling" is absent but "model" is there; try the base forms.
            for lemma in candidate_lemmas(word):
                phonetic, definitions = await _fetch_dictionary(client, lemma)
                if definitions:
                    source = f"dictionaryapi ({lemma})"
                    break

    if not definitions:
        definitions = await _ai_definitions(word, context, target_lang)
        if definitions:
            source = "ai"

    # The Chinese gloss always comes from the translation engine so a word lookup
    # works even with no AI key and no dictionary entry.
    try:
        gloss, *_ = await translator.translate_selection(
            session, word, engine_name=engine, target_lang=target_lang
        )
    except TranslationError as exc:
        logger.info("单词释义翻译失败 %s: %s", word, exc)
        gloss = ""
        if not definitions:
            raise VocabularyError(f"查询失败：{exc}") from exc

    existing = await session.scalar(
        select(VocabularyEntry).where(
            VocabularyEntry.user_id == user_id, VocabularyEntry.word == word
        )
    )
    return {
        "word": word,
        "phonetic": phonetic,
        "translation": gloss,
        "definitions": definitions,
        "source": source or "translate",
        "saved": existing is not None,
    }


# --- vocabulary book -------------------------------------------------------


def to_out(entry: VocabularyEntry) -> dict[str, object]:
    """Row to response dict, decoding the JSON definitions column."""
    try:
        raw = json.loads(entry.definitions or "[]")
    except json.JSONDecodeError:
        raw = []
    definitions = [DefinitionOut(**d) for d in raw if isinstance(d, dict)]
    return {
        "id": entry.id,
        "word": entry.word,
        "translation": entry.translation,
        "phonetic": entry.phonetic,
        "definitions": definitions,
        "context": entry.context,
        "note": entry.note,
        "document_id": entry.document_id,
        "document_title": entry.document_title,
        "page": entry.page,
        "review_count": entry.review_count,
        "familiarity": entry.familiarity,
        "last_reviewed_at": entry.last_reviewed_at,
        "created_at": entry.created_at,
    }


async def save_word(
    session: AsyncSession, user_id: int, payload: VocabularyCreateIn
) -> VocabularyEntry:
    """Add a word, or refresh the existing entry with any new detail."""
    word = payload.word.strip()
    if not word:
        raise VocabularyError("单词不能为空")

    title = None
    if payload.document_id is not None:
        document = await session.get(Document, payload.document_id)
        if document is None or document.user_id != user_id:
            raise VocabularyError("来源文档不存在")
        title = document.title

    definitions = json.dumps([d.model_dump() for d in payload.definitions], ensure_ascii=False)
    entry = await session.scalar(
        select(VocabularyEntry).where(
            VocabularyEntry.user_id == user_id, VocabularyEntry.word == word
        )
    )
    if entry is None:
        entry = VocabularyEntry(user_id=user_id, word=word)
        session.add(entry)

    entry.translation = payload.translation or entry.translation
    entry.phonetic = payload.phonetic or entry.phonetic
    if payload.definitions:
        entry.definitions = definitions
    entry.context = payload.context or entry.context
    entry.note = payload.note or entry.note
    if payload.document_id is not None:
        entry.document_id = payload.document_id
        entry.document_title = title
        entry.page = payload.page

    await session.commit()
    await session.refresh(entry)
    return entry


async def list_words(
    session: AsyncSession,
    user_id: int,
    query: str | None = None,
    document_id: int | None = None,
    max_familiarity: int | None = None,
) -> list[VocabularyEntry]:
    statement = (
        select(VocabularyEntry)
        .where(VocabularyEntry.user_id == user_id)
        .order_by(VocabularyEntry.created_at.desc())
    )
    if query:
        statement = statement.where(VocabularyEntry.word.ilike(f"%{query.strip()}%"))
    if document_id is not None:
        statement = statement.where(VocabularyEntry.document_id == document_id)
    if max_familiarity is not None:
        statement = statement.where(VocabularyEntry.familiarity <= max_familiarity)
    return list((await session.scalars(statement)).all())


async def get_word(session: AsyncSession, user_id: int, entry_id: int) -> VocabularyEntry:
    entry = await session.get(VocabularyEntry, entry_id)
    if entry is None or entry.user_id != user_id:
        raise VocabularyError("单词不存在")
    return entry


async def delete_word(session: AsyncSession, user_id: int, entry_id: int) -> None:
    entry = await get_word(session, user_id, entry_id)
    await session.delete(entry)
    await session.commit()
