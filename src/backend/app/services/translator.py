"""Translation orchestration: whole documents and ad-hoc selections.

Document jobs are resumable: already-translated blocks are skipped unless the
caller forces a redo, and progress is written to the document row so the reader
can poll it. Selection translation goes through a content-addressed cache.
"""

from __future__ import annotations

import asyncio
import logging

from sqlalchemy import func, select
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.db import SessionLocal
from app.models import Block, BlockTranslation, Document, TranslationCache
from app.translation import TranslationError, cache_key, fallback_chain, get_engine
from app.user_config import get_user_config

logger = logging.getLogger(__name__)

# Blocks pulled from the DB per round trip during a document job.
_CHUNK_SIZE = 24
# Block kinds that carry no translatable prose.
_SKIP_KINDS = frozenset({"formula"})
# Reference lists are long and rarely worth translating.
_SKIP_REFERENCES = True

_running: dict[int, asyncio.Task] = {}


def _should_translate(block: Block) -> bool:
    if block.kind in _SKIP_KINDS:
        return False
    if _SKIP_REFERENCES and block.kind == "reference":
        return False
    return bool(block.text.strip())


def resolve_options(
    engine: str | None, source_lang: str | None, target_lang: str | None
) -> tuple[str, str, str]:
    config = get_user_config()
    settings = get_settings()
    return (
        (engine or config.default_engine).lower(),
        source_lang or settings.default_source_lang,
        target_lang or config.default_target_lang,
    )


# --- selection translation -------------------------------------------------


async def translate_selection(
    session: AsyncSession,
    text: str,
    engine_name: str | None = None,
    source_lang: str | None = None,
    target_lang: str | None = None,
) -> tuple[str, str, str, str, bool]:
    """Translate a snippet, returning (result, engine, source, target, cached)."""
    engine_name, source_lang, target_lang = resolve_options(engine_name, source_lang, target_lang)
    text = text.strip()
    key = cache_key(text, engine_name, source_lang, target_lang)

    cached = await session.get(TranslationCache, key)
    if cached is not None:
        return cached.translated_text, engine_name, source_lang, target_lang, True

    translated, used_engine = await _translate_with_fallback(
        engine_name, [text], source_lang, target_lang
    )
    result = translated[0]

    # Cache under the engine that actually produced the result, so a later
    # request for that engine reuses it and the reported engine stays honest.
    if used_engine != engine_name:
        key = cache_key(text, used_engine, source_lang, target_lang)

    # Concurrent identical selections race here; the upsert makes the loser a no-op.
    await session.execute(
        sqlite_insert(TranslationCache)
        .values(
            key=key,
            source_text=text,
            translated_text=result,
            engine=used_engine,
            source_lang=source_lang,
            target_lang=target_lang,
        )
        .on_conflict_do_nothing(index_elements=[TranslationCache.key])
    )
    await session.commit()
    return result, used_engine, source_lang, target_lang, False


async def _translate_with_fallback(
    engine_name: str, texts: list[str], source_lang: str, target_lang: str
) -> tuple[list[str], str]:
    """Translate via `engine_name`, trying other free engines if it fails.

    Returns the results plus the engine that produced them. Raises the *first*
    engine's error when everything fails — that is the one the user asked for,
    so its message is the most actionable.
    """
    chain = fallback_chain(engine_name)
    first_error: TranslationError | None = None
    # If the chosen engine is cooling down, say so instead of just trying a
    # backup — the user needs to know why their preferred engine was skipped.
    chosen = get_engine(engine_name)
    if chosen.in_cooldown:
        first_error = TranslationError(
            f"{chosen.label} 因请求过于频繁被暂时停用"
            f"（约 {chosen.cooldown_remaining():.0f} 秒后恢复），已尝试备用引擎。"
        )

    for engine in chain:
        try:
            return await engine.translate(texts, source_lang, target_lang), engine.name
        except TranslationError as exc:
            if first_error is None:
                first_error = exc
            if engine is not chain[-1]:
                logger.warning("引擎 %s 失败，尝试下一个：%s", engine.name, exc)

    raise first_error or TranslationError("没有可用的翻译引擎")


async def translate_single_block(
    session: AsyncSession,
    block: Block,
    engine: str | None = None,
    source_lang: str | None = None,
    target_lang: str | None = None,
    force: bool = False,
) -> tuple[str, str]:
    """Translate one paragraph on demand, returning (text, engine).

    Lets the reader translate just the paragraph being read instead of paying for
    a whole document. Results share the same table as full-document jobs, so a
    later full run treats them as already done.
    """
    engine_name, source_lang, target_lang = resolve_options(engine, source_lang, target_lang)

    if not force:
        existing = await session.scalar(
            select(BlockTranslation.text).where(
                BlockTranslation.block_id == block.id,
                BlockTranslation.engine == engine_name,
                BlockTranslation.target_lang == target_lang,
            )
        )
        if existing:
            return existing, engine_name

    if not _should_translate(block):
        raise TranslationError("该段落无需翻译（公式或参考文献）")

    results, _ = await _translate_with_fallback(engine_name, [block.text], source_lang, target_lang)
    translated = results[0].strip()
    if not translated:
        raise TranslationError("翻译引擎返回了空结果")

    await session.execute(
        sqlite_insert(BlockTranslation)
        .values(
            block_id=block.id,
            engine=engine_name,
            target_lang=target_lang,
            text=translated,
        )
        .on_conflict_do_update(
            index_elements=[
                BlockTranslation.block_id,
                BlockTranslation.engine,
                BlockTranslation.target_lang,
            ],
            set_={"text": translated},
        )
    )
    await session.commit()
    return translated, engine_name


# --- document translation --------------------------------------------------


async def _pending_block_ids(
    session: AsyncSession, document_id: int, engine: str, target_lang: str, force: bool
) -> list[int]:
    """Blocks still needing translation, in reading order."""
    statement = (
        select(Block.id).where(Block.document_id == document_id).order_by(Block.page, Block.index)
    )
    if not force:
        translated = select(BlockTranslation.block_id).where(
            BlockTranslation.engine == engine,
            BlockTranslation.target_lang == target_lang,
        )
        statement = statement.where(Block.id.not_in(translated))
    return list((await session.scalars(statement)).all())


async def _translate_chunk(
    session: AsyncSession, blocks: list[Block], engine_name: str, source_lang: str, target_lang: str
) -> int:
    """Translate one chunk and persist it. Returns the number of blocks stored."""
    translatable = [b for b in blocks if _should_translate(b)]
    if not translatable:
        return 0

    results, _ = await _translate_with_fallback(
        engine_name, [b.text for b in translatable], source_lang, target_lang
    )

    # Stored under the *requested* engine even when a backup produced the text.
    # The reader queries blocks by engine, so filing a fallback chunk under the
    # backup's name would leave visible gaps in the side-by-side view.
    rows = [
        {
            "block_id": block.id,
            "engine": engine_name,
            "target_lang": target_lang,
            "text": translated,
        }
        for block, translated in zip(translatable, results, strict=True)
        if translated.strip()
    ]
    if not rows:
        return 0

    # Re-running a job must overwrite, not fail on the uniqueness constraint.
    await session.execute(
        sqlite_insert(BlockTranslation)
        .values(rows)
        .on_conflict_do_update(
            index_elements=[
                BlockTranslation.block_id,
                BlockTranslation.engine,
                BlockTranslation.target_lang,
            ],
            set_={"text": sqlite_insert(BlockTranslation).excluded.text},
        )
    )
    await session.commit()
    return len(rows)


async def _run_document_job(
    document_id: int, engine_name: str, source_lang: str, target_lang: str, force: bool
) -> None:
    async with SessionLocal() as session:
        document = await session.get(Document, document_id)
        if document is None:
            return
        document.translate_status = "running"
        document.translate_engine = engine_name
        document.target_lang = target_lang
        document.translate_error = None
        # Force-retranslates rewrite the same (block_id, engine, target_lang)
        # rows in place, so the counter must restart from zero or it will end
        # up doubling the previous run's total.
        document.translated_blocks = (
            0 if force else await _count_translated(session, document_id, engine_name, target_lang)
        )
        await session.commit()

        try:
            block_ids = await _pending_block_ids(
                session, document_id, engine_name, target_lang, force
            )
            for start in range(0, len(block_ids), _CHUNK_SIZE):
                chunk_ids = block_ids[start : start + _CHUNK_SIZE]
                blocks = list(
                    (await session.scalars(select(Block).where(Block.id.in_(chunk_ids)))).all()
                )
                blocks.sort(key=lambda b: (b.page, b.index))
                stored = await _translate_chunk(
                    session, blocks, engine_name, source_lang, target_lang
                )
                if stored:
                    document.translated_blocks += stored
                    await session.commit()

            document.translate_status = "done"
            await session.commit()
            logger.info("文档 %s 翻译完成，共 %s 段", document_id, document.translated_blocks)
        except asyncio.CancelledError:
            document.translate_status = "failed"
            document.translate_error = "任务已取消"
            await session.commit()
            raise
        except (TranslationError, Exception) as exc:  # noqa: BLE001 — surfaced in the UI
            logger.warning("文档 %s 翻译失败: %s", document_id, exc)
            document.translate_status = "failed"
            document.translate_error = str(exc)
            await session.commit()
        finally:
            _running.pop(document_id, None)


async def _count_translated(
    session: AsyncSession, document_id: int, engine: str, target_lang: str
) -> int:
    return (
        await session.scalar(
            select(func.count())
            .select_from(BlockTranslation)
            .join(Block, Block.id == BlockTranslation.block_id)
            .where(
                Block.document_id == document_id,
                BlockTranslation.engine == engine,
                BlockTranslation.target_lang == target_lang,
            )
        )
    ) or 0


async def start_document_job(
    session: AsyncSession,
    document: Document,
    engine: str | None = None,
    source_lang: str | None = None,
    target_lang: str | None = None,
    force: bool = False,
) -> Document:
    """Queue a full-text translation. A job already in flight is left alone."""
    if document.parse_status != "ready":
        raise TranslationError("文档尚未解析完成，请稍后重试")
    if document.id in _running and not _running[document.id].done():
        return document

    engine_name, source_lang, target_lang = resolve_options(engine, source_lang, target_lang)
    get_engine(engine_name)  # validate before advertising the job as queued

    document.translate_status = "queued"
    document.translate_engine = engine_name
    document.target_lang = target_lang
    document.translate_error = None
    await session.commit()

    task = asyncio.create_task(
        _run_document_job(document.id, engine_name, source_lang, target_lang, force)
    )
    _running[document.id] = task
    return document


async def job_status(session: AsyncSession, document: Document) -> dict[str, object]:
    total = (
        await session.scalar(
            select(func.count()).select_from(Block).where(Block.document_id == document.id)
        )
    ) or 0
    return {
        "document_id": document.id,
        "status": document.translate_status,
        "translated_blocks": document.translated_blocks,
        "block_total": total,
        "engine": document.translate_engine,
        "target_lang": document.target_lang,
        "error": document.translate_error,
    }


async def cancel_document_job(document_id: int) -> bool:
    task = _running.get(document_id)
    if task is None or task.done():
        return False
    task.cancel()
    return True


async def blocks_with_translations(
    session: AsyncSession,
    document_id: int,
    page: int | None = None,
    engine: str | None = None,
    target_lang: str | None = None,
) -> list[tuple[Block, str | None]]:
    """Blocks in reading order, each paired with its translation if present."""
    config = get_user_config()
    engine = engine or config.default_engine
    target_lang = target_lang or config.default_target_lang

    statement = (
        select(Block, BlockTranslation.text)
        .outerjoin(
            BlockTranslation,
            (BlockTranslation.block_id == Block.id)
            & (BlockTranslation.engine == engine)
            & (BlockTranslation.target_lang == target_lang),
        )
        .where(Block.document_id == document_id)
        .order_by(Block.page, Block.index)
    )
    if page is not None:
        statement = statement.where(Block.page == page)
    return [(block, text) for block, text in (await session.execute(statement)).all()]
