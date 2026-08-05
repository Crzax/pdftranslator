"""Library and full-text translation endpoints."""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.dependencies import CurrentUser
from app.models import Block, User
from app.schemas import (
    BlockOut,
    DocumentDetailOut,
    DocumentSummaryOut,
    DocumentUpdateIn,
    PageBlocksOut,
    TranslateBlockIn,
    TranslateDocumentIn,
    TranslateJobOut,
)
from app.services import library, translator
from app.translation import TranslationError

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/documents", tags=["library"])


async def _load(session: AsyncSession, document_id: int, user: User):
    try:
        return await library.get_document(session, user.id, document_id)
    except library.LibraryError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("", response_model=list[DocumentSummaryOut])
async def list_documents(
    q: str | None = Query(default=None, description="按标题模糊搜索"),
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    return await library.list_documents(session, user.id, q)


@router.post("", response_model=DocumentDetailOut, status_code=201)
async def upload_document(
    background: BackgroundTasks,
    file: UploadFile,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Import a PDF. Parsing continues in the background; poll the document."""
    content = await file.read()
    try:
        document = await library.import_pdf(
            session, user.id, file.filename or "document.pdf", content
        )
    except library.LibraryError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if document.parse_status in ("pending", "failed"):
        background.add_task(library.parse_document, document.id)
    total = await library.block_total(session, user.id, document.id)
    return DocumentDetailOut(
        **DocumentSummaryOut.model_validate(document).model_dump(), block_total=total
    )


@router.get("/{document_id}", response_model=DocumentDetailOut)
async def get_document(
    document_id: int, user: CurrentUser = None, session: AsyncSession = Depends(get_session)
):
    document = await _load(session, document_id, user)
    total = await library.block_total(session, user.id, document_id)
    return DocumentDetailOut(
        **DocumentSummaryOut.model_validate(document).model_dump(), block_total=total
    )


@router.patch("/{document_id}", response_model=DocumentSummaryOut)
async def update_document(
    document_id: int,
    payload: DocumentUpdateIn,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Rename a document or record reading progress."""
    document = await _load(session, document_id, user)
    if payload.title is not None:
        document.title = payload.title.strip() or document.title
    if payload.last_read_page is not None:
        document.last_read_page = payload.last_read_page
        document.last_opened_at = datetime.now(UTC)
    await session.commit()
    await session.refresh(document)
    return document


@router.delete("/{document_id}", status_code=204)
async def delete_document(
    document_id: int, user: CurrentUser = None, session: AsyncSession = Depends(get_session)
):
    try:
        await library.delete_document(session, user.id, document_id)
    except library.LibraryError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("/{document_id}/file")
async def download_document(
    document_id: int, user: CurrentUser = None, session: AsyncSession = Depends(get_session)
):
    """Serve the original PDF for pdf.js to render."""
    document = await _load(session, document_id, user)
    path = library.document_path(document)
    if not path.exists():
        raise HTTPException(status_code=410, detail="源文件已丢失，请重新导入")
    return FileResponse(
        path,
        media_type="application/pdf",
        filename=document.filename,
        headers={"Content-Disposition": f'inline; filename="document-{document_id}.pdf"'},
    )


@router.post("/{document_id}/reparse", response_model=DocumentDetailOut)
async def reparse_document(
    document_id: int,
    background: BackgroundTasks,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    document = await _load(session, document_id, user)
    background.add_task(library.parse_document, document.id)
    total = await library.block_total(session, user.id, document_id)
    return DocumentDetailOut(
        **DocumentSummaryOut.model_validate(document).model_dump(), block_total=total
    )


@router.get("/{document_id}/blocks", response_model=PageBlocksOut)
async def get_blocks(
    document_id: int,
    page: int | None = Query(default=None, ge=1, description="省略则返回全文段落"),
    engine: str | None = None,
    target_lang: str | None = None,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Paragraph blocks with their translations — the side-by-side data source."""
    await _load(session, document_id, user)
    pairs = await translator.blocks_with_translations(
        session, document_id, page, engine, target_lang
    )
    blocks = [
        BlockOut(
            **BlockOut.model_validate(block).model_dump(exclude={"translation"}), translation=text
        )
        for block, text in pairs
    ]
    return PageBlocksOut(document_id=document_id, page=page or 0, blocks=blocks)


@router.post("/{document_id}/blocks/{block_id}/translate", response_model=BlockOut)
async def translate_block(
    document_id: int,
    block_id: int,
    payload: TranslateBlockIn,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Translate a single paragraph, so reading one section costs one request."""
    await _load(session, document_id, user)
    block = await session.get(Block, block_id)
    if block is None or block.document_id != document_id:
        raise HTTPException(status_code=404, detail="段落不存在")

    try:
        translated, _ = await translator.translate_single_block(
            session,
            block,
            engine=payload.engine,
            source_lang=payload.source_lang,
            target_lang=payload.target_lang,
            force=payload.force,
        )
    except TranslationError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    return BlockOut(
        **BlockOut.model_validate(block).model_dump(exclude={"translation"}),
        translation=translated,
    )


@router.post("/{document_id}/translate", response_model=TranslateJobOut)
async def translate_document(
    document_id: int,
    payload: TranslateDocumentIn,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Start (or resume) a full-text translation job."""
    document = await _load(session, document_id, user)
    try:
        await translator.start_document_job(
            session,
            document,
            engine=payload.engine,
            source_lang=payload.source_lang,
            target_lang=payload.target_lang,
            force=payload.force,
        )
    except TranslationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return TranslateJobOut(**await translator.job_status(session, document))


@router.get("/{document_id}/translate", response_model=TranslateJobOut)
async def translation_status(
    document_id: int, user: CurrentUser = None, session: AsyncSession = Depends(get_session)
):
    document = await _load(session, document_id, user)
    return TranslateJobOut(**await translator.job_status(session, document))


@router.delete("/{document_id}/translate", response_model=TranslateJobOut)
async def cancel_translation(
    document_id: int, user: CurrentUser = None, session: AsyncSession = Depends(get_session)
):
    document = await _load(session, document_id, user)
    await translator.cancel_document_job(document_id)
    # Give the task a moment to record its cancelled state before reporting.
    await asyncio.sleep(0.05)
    await session.refresh(document)
    return TranslateJobOut(**await translator.job_status(session, document))
