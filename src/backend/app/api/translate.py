"""Selection translation, engine listing and runtime settings."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.db import get_session
from app.dependencies import CurrentUser
from app.models import User
from app.schemas import (
    EngineOut,
    SettingsOut,
    SettingsUpdateIn,
    TranslateTextIn,
    TranslateTextOut,
)
from app.services import translator
from app.translation import TranslationError, describe_engines
from app.user_config import get_user_config, set_user_config

router = APIRouter(prefix="/api", tags=["translate"])


@router.post("/translate", response_model=TranslateTextOut)
async def translate_text(
    payload: TranslateTextIn,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Translate a selected phrase or sentence."""
    try:
        text, engine, source, target, cached = await translator.translate_selection(
            session,
            payload.text,
            engine_name=payload.engine,
            source_lang=payload.source_lang,
            target_lang=payload.target_lang,
        )
    except TranslationError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return TranslateTextOut(
        source_text=payload.text.strip(),
        translated_text=text,
        engine=engine,
        source_lang=source,
        target_lang=target,
        cached=cached,
    )


@router.get("/engines", response_model=list[EngineOut])
async def list_engines(user: CurrentUser = None):
    """Engines with a live availability probe, for the settings page."""
    return [EngineOut(**item) for item in await describe_engines()]


@router.get("/settings", response_model=SettingsOut)
async def read_settings(user: CurrentUser = None, session: AsyncSession = Depends(get_session)):
    config = get_user_config()
    # Admins always have access to the shared global config; regular users only
    # when an admin granted it. Either way the opt-in must be on to actually use
    # it, and its details must never be echoed back to anyone.
    can_use_global = user.role == "admin" or user.allow_global_ai
    using_global = can_use_global and user.use_global_ai
    return SettingsOut(
        default_engine=config.default_engine,
        default_target_lang=config.default_target_lang,
        ai_base_url="" if using_global else config.ai_base_url,
        ai_model="" if using_global else config.ai_model,
        ai_key_set=False if using_global else bool(config.ai_api_key),
        ai_extra_headers="" if using_global else config.ai_extra_headers_raw,
        ai_auth_scheme="bearer" if using_global else config.ai_auth_scheme,
        proxy=get_settings().proxy,
        allow_global_ai=can_use_global,
        use_global_ai=user.use_global_ai,
    )


@router.put("/settings", response_model=SettingsOut)
async def update_settings(
    payload: SettingsUpdateIn,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
):
    """Persist overrides on the current user's row. The API key is never echoed back."""
    # Reload in this session (the dependency's user belongs to another session).
    account = await session.get(User, user.id)
    data = payload.model_dump(exclude_none=True)
    for key, value in data.items():
        if hasattr(account, key):
            setattr(account, key, value)
    await session.commit()
    # Point the per-request config at the freshly-persisted account so the
    # response and any later service call in this request see the new values.
    set_user_config(account)
    return await read_settings(user, session)
