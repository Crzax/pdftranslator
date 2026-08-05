"""User highlights and notes pinned to a document page."""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.dependencies import CurrentUser
from app.models import Document, DocumentAnnotation

router = APIRouter(prefix="/api/documents", tags=["annotations"])


class AnnotationIn(BaseModel):
    page: int = Field(ge=1, le=100_000)
    kind: str = Field(default="highlight", pattern="^(highlight|note)$")
    color: str = Field(default="yellow", max_length=16)
    x0: float
    y0: float
    x1: float
    y1: float
    text: str = Field(default="", max_length=4_000)
    note: str = Field(default="", max_length=4_000)


class AnnotationOut(BaseModel):
    id: int
    page: int
    kind: str
    color: str
    x0: float
    y0: float
    x1: float
    y1: float
    text: str
    note: str
    created_at: datetime
    updated_at: datetime


async def _load_document(session: AsyncSession, document_id: int, user_id: int) -> Document:
    document = await session.get(Document, document_id)
    if document is None or document.user_id != user_id:
        raise HTTPException(status_code=404, detail="文档不存在")
    return document


@router.get("/{document_id}/annotations", response_model=list[AnnotationOut])
async def list_annotations(
    document_id: int,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
) -> list[DocumentAnnotation]:
    await _load_document(session, document_id, user.id)
    return (
        await session.scalars(
            select(DocumentAnnotation)
            .where(DocumentAnnotation.document_id == document_id)
            .order_by(DocumentAnnotation.page, DocumentAnnotation.id)
        )
    ).all()


@router.post(
    "/{document_id}/annotations",
    response_model=AnnotationOut,
    status_code=201,
)
async def create_annotation(
    document_id: int,
    payload: AnnotationIn,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
) -> DocumentAnnotation:
    await _load_document(session, document_id, user.id)
    annotation = DocumentAnnotation(
        user_id=user.id,
        document_id=document_id,
        page=payload.page,
        kind=payload.kind,
        color=payload.color,
        x0=payload.x0,
        y0=payload.y0,
        x1=payload.x1,
        y1=payload.y1,
        text=payload.text,
        note=payload.note,
    )
    session.add(annotation)
    await session.commit()
    await session.refresh(annotation)
    return annotation


@router.delete("/{document_id}/annotations/{annotation_id}", status_code=204)
async def delete_annotation(
    document_id: int,
    annotation_id: int,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
) -> None:
    annotation = await session.get(DocumentAnnotation, annotation_id)
    if annotation is None or annotation.document_id != document_id or annotation.user_id != user.id:
        raise HTTPException(status_code=404, detail="批注不存在")
    await session.delete(annotation)
    await session.commit()
