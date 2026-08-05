"""Word lookup and vocabulary book endpoints."""

from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.dependencies import CurrentUser
from app.schemas import (
    LookupOut,
    VocabularyCreateIn,
    VocabularyOut,
    VocabularyUpdateIn,
)
from app.services import vocabulary
from app.translation import get_http_client

router = APIRouter(prefix="/api/vocabulary", tags=["vocabulary"])


@router.get("/lookup", response_model=LookupOut)
async def lookup_word(
    word: str = Query(min_length=1, max_length=200),
    context: str = Query(default="", max_length=2000, description="所在句子，供 AI 释义参考"),
    engine: str | None = None,
    target_lang: str | None = None,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Look up a highlighted word: phonetics, definitions, examples and gloss."""
    try:
        result = await vocabulary.lookup(
            session, get_http_client(), user.id, word, context, engine, target_lang
        )
    except vocabulary.VocabularyError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return LookupOut(**result)


@router.get("", response_model=list[VocabularyOut])
async def list_words(
    q: str | None = Query(default=None, description="按单词模糊搜索"),
    document_id: int | None = Query(default=None, description="仅看某文档收集的词"),
    max_familiarity: int | None = Query(
        default=None, ge=0, le=5, description="复习模式：只取熟悉度不高于该值的词"
    ),
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    entries = await vocabulary.list_words(session, user.id, q, document_id, max_familiarity)
    return [VocabularyOut(**vocabulary.to_out(e)) for e in entries]


@router.post("", response_model=VocabularyOut, status_code=201)
async def save_word(
    payload: VocabularyCreateIn,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Add the selected word to the book, or enrich an existing entry."""
    try:
        entry = await vocabulary.save_word(session, user.id, payload)
    except vocabulary.VocabularyError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return VocabularyOut(**vocabulary.to_out(entry))


@router.patch("/{entry_id}", response_model=VocabularyOut)
async def update_word(
    entry_id: int,
    payload: VocabularyUpdateIn,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Edit notes, or record a review to advance familiarity."""
    try:
        entry = await vocabulary.get_word(session, user.id, entry_id)
    except vocabulary.VocabularyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    if payload.translation is not None:
        entry.translation = payload.translation
    if payload.note is not None:
        entry.note = payload.note
    if payload.familiarity is not None:
        entry.familiarity = payload.familiarity
    if payload.mark_reviewed:
        entry.review_count += 1
        entry.last_reviewed_at = datetime.now(UTC)
        if payload.familiarity is None:
            entry.familiarity = min(5, entry.familiarity + 1)

    await session.commit()
    await session.refresh(entry)
    return VocabularyOut(**vocabulary.to_out(entry))


@router.delete("/{entry_id}", status_code=204)
async def delete_word(
    entry_id: int, user: CurrentUser = None, session: AsyncSession = Depends(get_session)
):
    try:
        await vocabulary.delete_word(session, user.id, entry_id)
    except vocabulary.VocabularyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
