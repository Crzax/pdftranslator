"""FastAPI application factory."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app import translation
from app.config import get_settings
from app.db import engine, init_db

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    settings = get_settings()
    logging.basicConfig(
        level=settings.log_level.upper(),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    settings.ensure_dirs()
    await init_db()
    await translation.startup()
    logger.info("服务已启动，数据目录 %s", settings.data_dir.resolve())
    try:
        yield
    finally:
        await translation.shutdown()
        await engine.dispose()


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title="PDF Translator API",
        version="0.1.0",
        description="PDF 翻译阅读器后端：图书馆、全文翻译、划词翻译、单词本与 AI 助手",
        lifespan=lifespan,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # Imported here so `create_app` stays the single wiring point.
    from app.api import assistant, documents, translate, vocabulary

    app.include_router(documents.router)
    app.include_router(translate.router)
    app.include_router(vocabulary.router)
    app.include_router(assistant.router)

    @app.get("/api/health", tags=["meta"])
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    return app


app = create_app()
