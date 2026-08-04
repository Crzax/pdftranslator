"""Selection translation, engine listing and runtime settings."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.db import get_session
from app.runtime_config import get_runtime_config
from app.schemas import (
    EngineOut,
    SettingsOut,
    SettingsUpdateIn,
    TranslateTextIn,
    TranslateTextOut,
)
from app.services import translator
from app.translation import TranslationError, describe_engines

router = APIRouter(prefix="/api", tags=["translate"])


@router.post("/translate", response_model=TranslateTextOut)
async def translate_text(payload: TranslateTextIn, session: AsyncSession = Depends(get_session)):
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
async def list_engines():
    """Engines with a live availability probe, for the settings page."""
    return [EngineOut(**item) for item in await describe_engines()]


@router.get("/settings", response_model=SettingsOut)
async def read_settings():
    config = get_runtime_config()
    return SettingsOut(
        default_engine=config.default_engine,
        default_target_lang=config.default_target_lang,
        ai_base_url=config.ai_base_url,
        ai_model=config.ai_model,
        ai_key_set=bool(config.ai_api_key),
        ai_extra_headers=str(config.get("ai_extra_headers") or ""),
        ai_auth_scheme=config.ai_auth_scheme,
        proxy=get_settings().proxy,
    )


@router.put("/settings", response_model=SettingsOut)
async def update_settings(payload: SettingsUpdateIn):
    """Persist runtime overrides. The API key is never echoed back."""
    get_runtime_config().update(payload.model_dump(exclude_none=True))
    return await read_settings()
