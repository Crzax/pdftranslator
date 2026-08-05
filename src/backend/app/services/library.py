"""Library service: importing, storing and listing documents.

Uploads are content-addressed by SHA-256, so re-importing the same PDF returns
the existing library entry instead of duplicating the file. Parsing runs off the
request path because a large PDF takes seconds to extract.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
from pathlib import Path

from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.db import SessionLocal
from app.models import Block, Document
from app.pdf.parser import parse_pdf

logger = logging.getLogger(__name__)

_PDF_MAGIC = b"%PDF-"


class LibraryError(RuntimeError):
    """The document could not be imported or read."""


def _title_from_filename(filename: str) -> str:
    return Path(filename).stem.replace("_", " ").strip() or "未命名文档"


def document_path(document: Document) -> Path:
    return get_settings().uploads_dir / document.stored_name


async def import_pdf(
    session: AsyncSession, user_id: int, filename: str, content: bytes
) -> Document:
    """Store a PDF and register it in the user's library.

    Returns the existing document when this user imported the same bytes before.
    The underlying file is content-addressed and shared across users.

    Raises:
        LibraryError: the payload is empty, too large, or not a PDF.
    """
    settings = get_settings()
    if not content:
        raise LibraryError("上传内容为空")
    limit = settings.max_upload_mb * 1024 * 1024
    if len(content) > limit:
        raise LibraryError(f"文件超过 {settings.max_upload_mb} MB 上限")
    if not content.startswith(_PDF_MAGIC):
        raise LibraryError("仅支持 PDF 文件")

    digest = hashlib.sha256(content).hexdigest()
    existing = await session.scalar(
        select(Document).where(Document.user_id == user_id, Document.sha256 == digest)
    )
    if existing is not None:
        logger.info("文档已存在，复用 id=%s", existing.id)
        return existing

    settings.ensure_dirs()
    stored_name = f"{digest}.pdf"
    target = settings.uploads_dir / stored_name
    if not target.exists():
        # Write to a temporary file first so a crash cannot leave a truncated PDF
        # that later looks valid because its hash-named path exists.
        tmp = target.with_suffix(".part")
        await asyncio.to_thread(tmp.write_bytes, content)
        await asyncio.to_thread(tmp.replace, target)

    document = Document(
        user_id=user_id,
        title=_title_from_filename(filename),
        filename=filename,
        stored_name=stored_name,
        file_size=len(content),
        sha256=digest,
        parse_status="pending",
    )
    session.add(document)
    await session.commit()
    await session.refresh(document)
    return document


async def parse_document(document_id: int) -> None:
    """Extract blocks for a document. Safe to call repeatedly; replaces blocks."""
    async with SessionLocal() as session:
        document = await session.get(Document, document_id)
        if document is None:
            return
        document.parse_status = "parsing"
        document.parse_error = None
        await session.commit()

        path = document_path(document)
        try:
            parsed = await asyncio.to_thread(
                parse_pdf, path, _title_from_filename(document.filename)
            )
        except Exception as exc:  # noqa: BLE001 — recorded on the document for the UI
            logger.warning("解析文档 %s 失败: %s", document_id, exc)
            document.parse_status = "failed"
            document.parse_error = str(exc)
            await session.commit()
            return

        await session.execute(delete(Block).where(Block.document_id == document_id))
        session.add_all(
            [
                Block(
                    document_id=document_id,
                    page=b.page,
                    index=b.index,
                    text=b.text,
                    kind=b.kind,
                    x0=b.x0,
                    y0=b.y0,
                    x1=b.x1,
                    y1=b.y1,
                    font_size=b.font_size,
                    char_count=b.char_count,
                )
                for b in parsed.blocks
            ]
        )
        document.page_count = parsed.page_count
        document.author = parsed.author
        # A PDF's own /Title is usually better than the filename, but many papers
        # ship a meaningless one; only take it when it looks like a real title.
        if parsed.title and len(parsed.title) > 3:
            document.title = parsed.title
        document.parse_status = "ready"
        await session.commit()
        logger.info("文档 %s 解析完成，%d 个段落", document_id, len(parsed.blocks))


async def get_document(session: AsyncSession, user_id: int, document_id: int) -> Document:
    document = await session.get(Document, document_id)
    if document is None or document.user_id != user_id:
        raise LibraryError("文档不存在")
    return document


async def list_documents(
    session: AsyncSession, user_id: int, query: str | None = None
) -> list[Document]:
    statement = (
        select(Document)
        .where(Document.user_id == user_id)
        .order_by(Document.last_opened_at.desc().nullslast(), Document.created_at.desc())
    )
    if query:
        pattern = f"%{query.strip()}%"
        statement = statement.where(Document.title.ilike(pattern))
    return list((await session.scalars(statement)).all())


async def block_total(session: AsyncSession, user_id: int, document_id: int) -> int:
    """Block count, but only when the document belongs to the user."""
    await get_document(session, user_id, document_id)
    return (
        await session.scalar(
            select(func.count()).select_from(Block).where(Block.document_id == document_id)
        )
    ) or 0


async def delete_document(session: AsyncSession, user_id: int, document_id: int) -> None:
    """Remove a document, its blocks and its stored file."""
    document = await get_document(session, user_id, document_id)
    path = document_path(document)
    await session.delete(document)
    await session.commit()
    # Only unlink once the row is gone, so a failed delete never orphans the DB.
    if path.exists():
        await asyncio.to_thread(path.unlink, True)
