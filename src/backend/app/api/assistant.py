"""AI assistant endpoints: summary, streaming Q&A and chat history."""

from __future__ import annotations

import json
import logging

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.dependencies import CurrentUser
from app.models import User
from app.schemas import AskIn, ChatMessageOut, SummaryOut
from app.services import assistant, library
from app.services.retrieval import BM25Index

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/documents/{document_id}/assistant", tags=["assistant"])


async def _load(session: AsyncSession, document_id: int, user: User):
    try:
        return await library.get_document(session, user.id, document_id)
    except library.LibraryError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("/summary", response_model=SummaryOut)
async def get_summary(
    document_id: int,
    force: bool = False,
    cached_only: bool = False,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Whole-document summary. Generated once, then served from cache.

    `cached_only=true` never calls the model — it lets the reader show an
    existing summary on open without spending tokens.
    """
    document = await _load(session, document_id, user)
    try:
        summary, model, cached = await assistant.build_summary(
            session, document, force, cached_only
        )
    except assistant.AssistantError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return SummaryOut(document_id=document_id, summary=summary, model=model, cached=cached)


@router.post("/summary/stream")
async def stream_summary(
    document_id: int,
    force: bool = False,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Stream a whole-document summary as server-sent events.

    `delta` events carry the accumulating text; `cached` fires immediately when
    a summary already exists (unless `force`); `done` ends the stream. The
    result is cached, so re-opening the panel serves it without another model
    call.
    """
    document = await _load(session, document_id, user)

    async def event_stream():
        try:
            async for event in assistant.build_summary_stream(session, document, force):
                yield f"data: {json.dumps(event, ensure_ascii=False, default=str)}\n\n"
        except assistant.AssistantError as exc:
            error = {"type": "error", "message": str(exc)}
            yield f"data: {json.dumps(error, ensure_ascii=False)}\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/ask")
async def ask(
    document_id: int,
    payload: AskIn,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Ask about the document. Streams the answer as server-sent events.

    Event payloads: `citations` (sources, sent first), `delta` (text chunks),
    `done` (full answer), `error`.
    """
    document = await _load(session, document_id, user)

    async def event_stream():
        try:
            # `images` is the current field; a legacy single `image` still works.
            images = payload.images or ([payload.image] if payload.image else [])
            async for event in assistant.ask(
                session, document, payload.question, payload.top_k, images
            ):
                yield f"data: {json.dumps(event, ensure_ascii=False, default=str)}\n\n"
        except assistant.AssistantError as exc:
            error = {"type": "error", "message": str(exc)}
            yield f"data: {json.dumps(error, ensure_ascii=False)}\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/history", response_model=list[ChatMessageOut])
async def get_history(
    document_id: int, user: CurrentUser = None, session: AsyncSession = Depends(get_session)
):
    await _load(session, document_id, user)
    return [ChatMessageOut(**m) for m in await assistant.list_history(session, document_id)]


@router.delete("/history", status_code=204)
async def clear_history(
    document_id: int, user: CurrentUser = None, session: AsyncSession = Depends(get_session)
):
    await _load(session, document_id, user)
    await assistant.clear_history(session, document_id)


@router.get("/search")
async def search_passages(
    document_id: int,
    q: str,
    top_k: int = 8,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Keyword search across the document — powers in-reader jump-to-paragraph."""
    await _load(session, document_id, user)
    passages = await assistant.load_passages(session, document_id)
    hits = BM25Index(passages).search(q, top_k)
    return [
        {
            "block_id": hit.passage.block_id,
            "page": hit.passage.page,
            "score": round(hit.score, 4),
            "snippet": hit.passage.text[:200],
        }
        for hit in hits
    ]
