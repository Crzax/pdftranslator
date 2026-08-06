"""Library service: importing, storing and listing documents.

Uploads are content-addressed by SHA-256, so re-importing the same PDF returns
the existing library entry instead of duplicating the file. Parsing runs off the
request path because a large PDF takes seconds to extract.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
from pathlib import Path

from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.db import SessionLocal
from app.models import Block, Document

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
    """Extract blocks for a document. Safe to call repeatedly; replaces blocks.

    Big PDFs return from page one as soon as the first page is parsed: the
    eager path sets `parse_status='ready'` and schedules a background task to
    parse the remaining pages. The reader sees page 1 immediately and later
    pages arrive without a re-fetch.
    """
    async with SessionLocal() as session:
        document = await session.get(Document, document_id)
        if document is None:
            return
        document.parse_status = "parsing"
        document.parse_error = None
        await session.commit()

        path = document_path(document)
        fallback_title = _title_from_filename(document.filename)

        try:
            body_size = await asyncio.to_thread(_safe_body_size, path)
            # First pass: page 1 only. The user can read the document
            # immediately; the rest fills in via the background task.
            page_one = await asyncio.to_thread(
                _safe_parse_pages, path, fallback_title, [1], body_size
            )
        except Exception as exc:  # noqa: BLE001 — recorded on the document for the UI
            logger.warning("解析文档 %s 失败: %s", document_id, exc)
            document.parse_status = "failed"
            document.parse_error = str(exc)
            await session.commit()
            return

        await session.execute(delete(Block).where(Block.document_id == document_id))
        _persist_blocks(session, document_id, page_one)
        document.page_count = await asyncio.to_thread(_page_count, path)
        document.author = await asyncio.to_thread(_author, path)
        document.title = await asyncio.to_thread(_title_from_meta, path, fallback_title)
        document.parse_status = "ready"
        await session.commit()
        logger.info(
            "文档 %s 首屏就绪，%d 个段落，剩余页后台解析",
            document_id,
            len(page_one),
        )

        # Page count == 1 → nothing more to do. Otherwise schedule the
        # background sweep.
        if document.page_count > 1:
            asyncio.create_task(
                _parse_remaining_pages(
                    document_id, path, fallback_title, body_size, document.page_count
                )
            )


def _persist_blocks(session: AsyncSession, document_id: int, blocks) -> None:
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
            for b in blocks
        ]
    )


def _safe_body_size(path: Path) -> float:
    from app.pdf.parser import body_font_size

    return body_font_size(path)


def _safe_parse_pages(path: Path, fallback_title: str, pages: list[int], body_size: float):
    from app.pdf.parser import parse_pdf_pages

    return parse_pdf_pages(path, fallback_title, pages, body_size)


def _page_count(path: Path) -> int:
    from app.pdf.parser import _read_doc_meta

    doc, _, _, count = _read_doc_meta(path, "")
    with doc:
        return count


def _author(path: Path) -> str | None:
    from app.pdf.parser import _read_doc_meta

    doc, _, author, _ = _read_doc_meta(path, "")
    with doc:
        return author


def _title_from_meta(path: Path, fallback_title: str) -> str:
    from app.pdf.parser import _read_doc_meta

    doc, title, _, _ = _read_doc_meta(path, fallback_title)
    with doc:
        # A PDF's own /Title is usually better than the filename, but many
        # papers ship a meaningless one; only take it when it looks like a real title.
        if title and len(title) > 3:
            return title
        return fallback_title


async def _parse_remaining_pages(
    document_id: int,
    path: Path,
    fallback_title: str,
    body_size: float,
    page_count: int,
) -> None:
    """Background sweep: parse pages 2..N in batches and persist them.

    Batches run concurrently. Each `parse_pdf_pages` call opens its own fitz
    document handle, so worker threads never share state; the semaphore caps
    how many batches parse at once so a huge PDF cannot exhaust the default
    executor. Results are persisted in page order once all workers finish, so
    the DB sees a single ordered sweep rather than interleaved writes.
    """
    remaining = list(range(2, page_count + 1))
    BATCH = 20
    batches = [remaining[offset : offset + BATCH] for offset in range(0, len(remaining), BATCH)]
    # PyMuPDF parsing is CPU-bound; parallel batches up to the core count so a
    # large PDF finishes its background sweep faster. (The default executor caps
    # threads anyway, so this just lets more batches run in flight.)
    semaphore = asyncio.Semaphore(max(2, os.cpu_count() or 2))

    async def parse_batch(batch: list[int]) -> tuple[list[int], list | None]:
        async with semaphore:
            try:
                blocks = await asyncio.to_thread(
                    _safe_parse_pages, path, fallback_title, batch, body_size
                )
                return batch, blocks
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "文档 %s 后台解析第 %d-%d 页失败: %s",
                    document_id,
                    batch[0],
                    batch[-1],
                    exc,
                )
                # Partial is better than nothing; the next batch still runs.
                return batch, None

    try:
        results = await asyncio.gather(*(parse_batch(batch) for batch in batches))
        for batch, blocks in results:
            if not blocks:
                continue
            async with SessionLocal() as session:
                _persist_blocks(session, document_id, blocks)
                await session.commit()
            logger.info(
                "文档 %s 后台解析页 %d-%d，%d 个段落",
                document_id,
                batch[0],
                batch[-1],
                len(blocks),
            )
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.warning("文档 %s 后台解析任务异常: %s", document_id, exc)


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
    stored_name = document.stored_name
    await session.delete(document)
    await session.commit()
    await cleanup_unreferenced_files(session, [stored_name])


async def cleanup_unreferenced_files(session: AsyncSession, stored_names: list[str]) -> None:
    """Unlink stored files that no remaining document row references.

    Files are content-addressed and shared: two users importing the same PDF
    get two rows but one file. Unlinking on the first row's delete would break
    the other row, so every removal path funnels through this check.
    """
    uploads = get_settings().uploads_dir
    for name in set(stored_names):
        remaining = await session.scalar(
            select(func.count()).select_from(Document).where(Document.stored_name == name)
        )
        path = uploads / name
        if not remaining and path.exists():
            await asyncio.to_thread(path.unlink, True)
