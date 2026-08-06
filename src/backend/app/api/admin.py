"""Administrator-only endpoints: user management and global configuration."""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import session as auth
from app.db import get_session
from app.dependencies import CurrentUser
from app.models import GlobalConfig, User

router = APIRouter(prefix="/api/admin", tags=["admin"])


def _require_admin(user: User) -> None:
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="仅管理员可操作")


# --- users ------------------------------------------------------------------


class AdminUserOut(BaseModel):
    id: int
    username: str
    role: str
    is_active: bool
    allow_global_ai: bool = False
    document_count: int = 0
    created_at: datetime | None


class UserCreateIn(BaseModel):
    username: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_.-]+$")
    password: str = Field(min_length=6, max_length=256)
    role: str = Field(default="user", pattern="^(admin|user)$")


class UserUpdateIn(BaseModel):
    is_active: bool | None = None
    role: str | None = Field(default=None, pattern="^(admin|user)$")
    allow_global_ai: bool | None = None


@router.get("/users", response_model=list[AdminUserOut])
async def list_users(
    user: CurrentUser = None, session: AsyncSession = Depends(get_session)
) -> list[dict]:
    _require_admin(user)
    from sqlalchemy import func

    from app.models import Document

    users = (await session.execute(select(User).order_by(User.created_at))).scalars().all()
    count_rows = await session.execute(
        select(Document.user_id, func.count()).group_by(Document.user_id)
    )
    counts = dict(count_rows.all())
    return [
        {
            "id": u.id,
            "username": u.username,
            "role": u.role,
            "is_active": u.is_active,
            "allow_global_ai": u.allow_global_ai,
            "document_count": counts.get(u.id, 0),
            "created_at": u.created_at,
        }
        for u in users
    ]


@router.post("/users", response_model=AdminUserOut, status_code=201)
async def create_user(
    payload: UserCreateIn,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
) -> dict:
    _require_admin(user)
    username = payload.username.strip()
    if await session.scalar(select(User).where(User.username == username)):
        raise HTTPException(status_code=409, detail="用户名已被占用")
    new_user = User(
        username=username,
        password_hash=auth.hash_password(payload.password),
        role=payload.role,
    )
    session.add(new_user)
    await session.commit()
    await session.refresh(new_user)
    return {
        "id": new_user.id,
        "username": new_user.username,
        "role": new_user.role,
        "is_active": new_user.is_active,
        "allow_global_ai": new_user.allow_global_ai,
        "document_count": 0,
        "created_at": new_user.created_at,
    }


@router.patch("/users/{user_id}", response_model=AdminUserOut)
async def update_user(
    user_id: int,
    payload: UserUpdateIn,
    admin: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
) -> dict:
    _require_admin(admin)
    target = await session.get(User, user_id)
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在")
    if target.id == admin.id:
        raise HTTPException(status_code=400, detail="不能修改自己的状态")
    if payload.is_active is not None:
        target.is_active = payload.is_active
    if payload.role is not None:
        target.role = payload.role
    if payload.allow_global_ai is not None:
        target.allow_global_ai = payload.allow_global_ai
        if not target.allow_global_ai:
            target.use_global_ai = False  # revoking the grant turns the opt-in off
    await session.commit()
    await session.refresh(target)
    return {
        "id": target.id,
        "username": target.username,
        "role": target.role,
        "is_active": target.is_active,
        "allow_global_ai": target.allow_global_ai,
        "document_count": 0,
        "created_at": target.created_at,
    }


@router.delete("/users/{user_id}", status_code=204)
async def delete_user(
    user_id: int,
    admin: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
) -> None:
    from app.models import Document
    from app.services.library import cleanup_unreferenced_files

    _require_admin(admin)
    target = await session.get(User, user_id)
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在")
    if target.id == admin.id:
        raise HTTPException(status_code=400, detail="不能删除自己")
    # The FK cascade removes the user's document rows; remember their files so
    # the unreferenced ones can be unlinked afterwards.
    stored_names = list(
        (
            await session.scalars(select(Document.stored_name).where(Document.user_id == user_id))
        ).all()
    )
    await session.delete(target)
    await session.commit()
    await cleanup_unreferenced_files(session, stored_names)


# --- global config -----------------------------------------------------------


class GlobalConfigOut(BaseModel):
    registration_open: bool
    default_engine: str
    default_target_lang: str
    ai_base_url: str
    ai_model: str
    ai_key_set: bool
    ai_extra_headers: str = ""
    ai_auth_scheme: str = "bearer"


class GlobalConfigUpdateIn(BaseModel):
    registration_open: bool | None = None
    default_engine: str | None = None
    default_target_lang: str | None = None
    ai_base_url: str | None = None
    ai_api_key: str | None = None
    ai_model: str | None = None
    ai_extra_headers: str | None = Field(default=None, max_length=4_000)
    ai_auth_scheme: str | None = Field(default=None, pattern="^(bearer|none)$")


@router.get("/config", response_model=GlobalConfigOut)
async def get_config(
    admin: CurrentUser = None, session: AsyncSession = Depends(get_session)
) -> GlobalConfigOut:
    _require_admin(admin)
    cfg = await session.get(GlobalConfig, 1)
    if cfg is None:
        cfg = GlobalConfig(id=1)
        session.add(cfg)
        await session.commit()
        await session.refresh(cfg)
    return _to_out(cfg)


@router.put("/config", response_model=GlobalConfigOut)
async def update_config(
    payload: GlobalConfigUpdateIn,
    admin: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
) -> GlobalConfigOut:
    _require_admin(admin)
    cfg = await session.get(GlobalConfig, 1)
    if cfg is None:
        cfg = GlobalConfig(id=1)
        session.add(cfg)
    data = payload.model_dump(exclude_unset=True)
    if "ai_api_key" in data:
        # An empty key clears the shared key; a non-empty one overwrites it.
        cfg.ai_api_key = data.pop("ai_api_key")
    for field, value in data.items():
        setattr(cfg, field, value)
    await session.commit()
    await session.refresh(cfg)
    return _to_out(cfg)


def _to_out(cfg: GlobalConfig) -> GlobalConfigOut:
    return GlobalConfigOut(
        registration_open=cfg.registration_open,
        default_engine=cfg.default_engine,
        default_target_lang=cfg.default_target_lang,
        ai_base_url=cfg.ai_base_url,
        ai_model=cfg.ai_model,
        ai_key_set=bool(cfg.ai_api_key),
        ai_extra_headers=cfg.ai_extra_headers,
        ai_auth_scheme=cfg.ai_auth_scheme,
    )
