"""The AI assistant: document summaries and grounded question answering.

A summary is generated once per document and cached, then reused as the standing
context for every question. Questions additionally retrieve the most relevant
paragraphs via BM25, so a long paper can be queried in detail without sending all
of it to the model.
"""

from __future__ import annotations

import json
import logging
from collections.abc import AsyncIterator

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Block, BlockTranslation, ChatMessage, Document, DocumentSummary
from app.services.retrieval import BM25Index, Passage, ScoredPassage
from app.translation import TranslationError, get_ai_client
from app.user_config import get_user_config

logger = logging.getLogger(__name__)

# Characters of source text fed to the summariser. Enough for a long paper's
# structure without blowing past a small model's context window.
_SUMMARY_CHAR_BUDGET = 14_000
# Turns of prior conversation replayed to the model.
_HISTORY_TURNS = 6
# Characters per retrieved paragraph included in the prompt.
_PASSAGE_CHAR_LIMIT = 1_200

_SUMMARY_PROMPT = (
    "你是学术文献助手。请阅读以下文献内容，用中文输出结构化摘要：\n"
    "1. **研究问题**：这篇文章要解决什么问题。\n"
    "2. **方法**：采用了什么方法或架构。\n"
    "3. **主要结论**：得到了哪些结果。\n"
    "4. **关键贡献**：3-5 条要点。\n"
    "只依据给定内容作答，不要编造未出现的信息。"
)

_ANSWER_SYSTEM = (
    "你是严谨的学术文献阅读助手，正在帮助用户理解一篇文档。\n"
    "规则：\n"
    "1. 仅依据【文档摘要】与【相关段落】回答，不要编造。\n"
    "2. 若资料不足以回答，直接说明缺少哪些信息，并建议用户查看哪一部分。\n"
    "3. 引用具体内容时标注页码，格式如（第 3 页）。\n"
    "4. 用中文回答，条理清晰，必要时分点。"
)


class AssistantError(RuntimeError):
    """The assistant could not produce a result."""


async def load_passages(session: AsyncSession, document_id: int) -> list[Passage]:
    """All paragraphs of a document, paired with translations when available."""
    config = get_user_config()
    rows = (
        await session.execute(
            select(Block, BlockTranslation.text)
            .outerjoin(
                BlockTranslation,
                (BlockTranslation.block_id == Block.id)
                & (BlockTranslation.target_lang == config.default_target_lang),
            )
            .where(Block.document_id == document_id, Block.kind != "reference")
            .order_by(Block.page, Block.index)
        )
    ).all()

    passages: list[Passage] = []
    seen: set[int] = set()
    for block, translation in rows:
        # The outer join can repeat a block once per engine; keep the first.
        if block.id in seen or not block.text.strip():
            continue
        seen.add(block.id)
        passages.append(
            Passage(
                block_id=block.id,
                page=block.page,
                text=block.text,
                translation=translation or "",
            )
        )
    return passages


def _source_excerpt(passages: list[Passage]) -> str:
    """Head of the document, trimmed to the summary budget."""
    parts: list[str] = []
    used = 0
    for passage in passages:
        text = passage.text.strip()
        if used + len(text) > _SUMMARY_CHAR_BUDGET:
            remaining = _SUMMARY_CHAR_BUDGET - used
            if remaining > 200:
                parts.append(text[:remaining])
            break
        parts.append(text)
        used += len(text)
    return "\n\n".join(parts)


async def build_summary(
    session: AsyncSession, document: Document, force: bool = False, cached_only: bool = False
) -> tuple[str, str, bool]:
    """Return (summary, model, cached). Generates and caches on first request.

    With `cached_only`, never calls the model: returns an empty summary when
    nothing is cached, so the UI can show a previous summary for free on load.
    """
    cached = await session.get(DocumentSummary, document.id)
    if cached is not None and not force:
        return cached.summary, cached.model, True
    if cached_only:
        return "", "", False

    ai = get_ai_client()
    if not ai.is_configured():
        raise AssistantError("尚未配置 AI 接口，请在设置中填写 base_url 与 api_key")

    passages = await load_passages(session, document.id)
    if not passages:
        raise AssistantError("文档尚未解析出正文，无法生成摘要")

    excerpt = _source_excerpt(passages)
    try:
        summary = await ai.complete(
            [
                {"role": "system", "content": _SUMMARY_PROMPT},
                {"role": "user", "content": f"文献标题：{document.title}\n\n{excerpt}"},
            ],
            temperature=0.3,
            max_tokens=6000,
        )
    except TranslationError as exc:
        raise AssistantError(str(exc)) from exc
    if not summary.strip():
        raise AssistantError("AI 返回了空摘要，请稍后重试")

    model = get_user_config().ai_model
    if cached is None:
        session.add(DocumentSummary(document_id=document.id, summary=summary, model=model))
    else:
        cached.summary, cached.model = summary, model
    await session.commit()
    return summary, model, False


async def build_summary_stream(
    session: AsyncSession, document: Document, force: bool = False
) -> AsyncIterator[dict[str, object]]:
    """Stream a summary as SSE `delta` events.

    `build_summary` persists the result once; this generator instead streams
    the model's tokens as they arrive so the UI can render incrementally, then
    persists the assembled summary at the end (same cache/context contract).

    A cached summary is served instantly via a `cached` event; with `force`
    the cache is skipped and the summary is regenerated (streamed) then
    overwritten.
    """
    ai = get_ai_client()
    if not ai.is_configured():
        raise AssistantError("尚未配置 AI 接口，请在设置中填写 base_url 与 api_key")

    cached = await session.get(DocumentSummary, document.id)
    if cached is not None and not force:
        yield {"type": "cached", "summary": cached.summary, "model": cached.model}
        return

    passages = await load_passages(session, document.id)
    if not passages:
        raise AssistantError("文档尚未解析出正文，无法生成摘要")

    excerpt = _source_excerpt(passages)
    messages: list[dict[str, object]] = [
        {"role": "system", "content": _SUMMARY_PROMPT},
        {"role": "user", "content": f"文献标题：{document.title}\n\n{excerpt}"},
    ]

    chunks: list[str] = []
    try:
        async for _reasoning, content in ai.stream(messages, temperature=0.3, max_tokens=6000):
            if content:
                chunks.append(content)
                yield {"type": "delta", "text": content}
            # Summaries don't surface the model's chain-of-thought even when it
            # exists; reasoning would just be noisy for an auto-generated summary.
    except TranslationError as exc:
        raise AssistantError(str(exc)) from exc

    summary = "".join(chunks).strip()
    if not summary:
        raise AssistantError("AI 返回了空摘要，请稍后重试")

    model = get_user_config().ai_model
    # Upsert: the row may pre-exist when force=true regenerated over a cache.
    if cached is None:
        session.add(DocumentSummary(document_id=document.id, summary=summary, model=model))
    else:
        cached.summary, cached.model = summary, model
    await session.commit()
    yield {"type": "done", "content": summary, "model": model}


async def _summary_for_context(session: AsyncSession, document: Document) -> str:
    """Cached summary if present; never generates one just to answer a question."""
    cached = await session.get(DocumentSummary, document.id)
    return cached.summary if cached else ""


def _format_passages(scored) -> str:
    blocks = []
    for item in scored:
        passage = item.passage
        text = passage.text[:_PASSAGE_CHAR_LIMIT]
        entry = f"[第 {passage.page} 页] {text}"
        if passage.translation:
            entry += f"\n（译文）{passage.translation[:_PASSAGE_CHAR_LIMIT]}"
        blocks.append(entry)
    return "\n\n".join(blocks)


async def _history(session: AsyncSession, document_id: int) -> list[dict[str, object]]:
    rows = list(
        (
            await session.scalars(
                select(ChatMessage)
                .where(ChatMessage.document_id == document_id)
                .order_by(ChatMessage.id.desc())
                .limit(_HISTORY_TURNS)
            )
        ).all()
    )
    return [{"role": m.role, "content": m.content} for m in reversed(rows)]


def _decode_images(raw: str) -> list[str]:
    """Rehydrate stored images. New rows store a JSON array; legacy rows stored
    a single base64 data URL. Both yield a list."""
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, list) else []
    except json.JSONDecodeError:
        return [raw]


async def ask(
    session: AsyncSession,
    document: Document,
    question: str,
    top_k: int = 6,
    images: list[str] | None = None,
) -> AsyncIterator[dict[str, object]]:
    """Answer a question about a document, streaming the reply.

    Yields `{"type": "citations", ...}` first so the UI can show sources
    immediately, then `{"type": "delta", ...}` chunks, then a final
    `{"type": "done", ...}`. Both turns are persisted.
    """
    ai = get_ai_client()
    if not ai.is_configured():
        raise AssistantError("尚未配置 AI 接口，请在设置中填写 base_url 与 api_key")

    passages = await load_passages(session, document.id)
    if not passages:
        raise AssistantError("文档尚未解析出正文，无法回答")

    scored = BM25Index(passages).search(question, top_k)
    # A question sharing no terms with the document still deserves an answer
    # grounded in something, so fall back to the opening paragraphs.
    if not scored:
        scored = [ScoredPassage(p, 0.0) for p in passages[:top_k]]

    citations = [
        {
            "block_id": item.passage.block_id,
            "page": item.passage.page,
            "snippet": item.passage.text[:160],
        }
        for item in scored
    ]

    summary = await _summary_for_context(session, document)
    context_parts = [f"文档标题：{document.title}"]
    if summary:
        context_parts.append(f"【文档摘要】\n{summary}")
    context_parts.append(f"【相关段落】\n{_format_passages(scored)}")
    context_parts.append(f"【用户问题】\n{question}")

    # With images, the final user turn carries the vision content as an OpenAI
    # multimodal array; the grounded context stays a plain-text part. A model
    # without vision rejects this, and its error propagates verbatim so the UI
    # can tell the user to switch to a vision-capable model.
    images = images or []
    user_content: str | list[dict[str, object]] = "\n\n".join(context_parts)
    if images:
        user_content = [
            {"type": "text", "text": "\n\n".join(context_parts)},
            *({"type": "image_url", "image_url": {"url": u}} for u in images),
        ]

    messages: list[dict[str, object]] = [
        {"role": "system", "content": _ANSWER_SYSTEM},
        *await _history(session, document.id),
        {"role": "user", "content": user_content},
    ]

    session.add(
        ChatMessage(
            document_id=document.id,
            role="user",
            content=question,
            image=json.dumps(images, ensure_ascii=False) if images else "",
            citations="[]",
        )
    )
    await session.commit()

    yield {"type": "citations", "citations": citations}

    content_chunks: list[str] = []
    reasoning_chunks: list[str] = []
    try:
        # 16000 gives a reasoning model room for thinking before the answer.
        async for reasoning, content in ai.stream(messages, temperature=0.3, max_tokens=16000):
            if reasoning:
                reasoning_chunks.append(reasoning)
                yield {"type": "reasoning", "text": reasoning}
            if content:
                content_chunks.append(content)
                yield {"type": "delta", "text": content}
    except TranslationError as exc:
        # Persist the failure so the transcript explains the gap.
        session.add(
            ChatMessage(
                document_id=document.id,
                role="assistant",
                content=f"（回答失败：{exc}）",
                citations=json.dumps(citations, ensure_ascii=False),
            )
        )
        await session.commit()
        yield {"type": "error", "message": str(exc)}
        return

    answer = "".join(content_chunks).strip()
    thinking = "".join(reasoning_chunks).strip()
    if not answer:
        # If a reasoning model exhausted max_tokens mid-thinking, surface what
        # it produced so the user can at least see the chain-of-thought rather
        # than a dead "（AI 未返回内容）". The UI hides it inside a collapsed box.
        if thinking:
            answer = f"（模型输出被截断，以下是思考过程：\n{thinking}\n）"
        else:
            raise AssistantError(
                "AI 未返回内容：模型输出可能被 token 上限截断，或当前模型不支持此请求"
            )
    session.add(
        ChatMessage(
            document_id=document.id,
            role="assistant",
            content=answer,
            reasoning=thinking,
            citations=json.dumps(citations, ensure_ascii=False),
        )
    )
    await session.commit()
    yield {"type": "done", "content": answer, "citations": citations}


async def list_history(session: AsyncSession, document_id: int) -> list[dict[str, object]]:
    rows = list(
        (
            await session.scalars(
                select(ChatMessage)
                .where(ChatMessage.document_id == document_id)
                .order_by(ChatMessage.id)
            )
        ).all()
    )
    out: list[dict[str, object]] = []
    for message in rows:
        try:
            citations = json.loads(message.citations or "[]")
        except json.JSONDecodeError:
            citations = []
        out.append(
            {
                "id": message.id,
                "role": message.role,
                "content": message.content,
                "reasoning": message.reasoning or "",
                "images": _decode_images(message.image or ""),
                "citations": citations,
                "created_at": message.created_at,
            }
        )
    return out


async def clear_history(session: AsyncSession, document_id: int) -> None:
    await session.execute(delete(ChatMessage).where(ChatMessage.document_id == document_id))
    await session.commit()
