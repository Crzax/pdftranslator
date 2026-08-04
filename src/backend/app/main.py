"""FastAPI application factory."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app import auth, translation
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

    @app.middleware("http")
    async def require_session(request: Request, call_next):
        """Gate the API behind the shared password, when one is configured."""
        password = get_settings().app_password
        path = request.url.path
        if (
            auth.is_enabled(password)
            and path.startswith("/api/")
            and not path.startswith(auth.PUBLIC_PREFIXES)
            and not auth.request_is_authenticated(request, password)
        ):
            return JSONResponse({"detail": "请先登录"}, status_code=401)
        return await call_next(request)

    # Imported here so `create_app` stays the single wiring point.
    from app.api import assistant, documents, translate, vocabulary
    from app.api import auth as auth_router

    app.include_router(auth_router.router)
    app.include_router(documents.router)
    app.include_router(translate.router)
    app.include_router(vocabulary.router)
    app.include_router(assistant.router)

    @app.get("/api/health", tags=["meta"])
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    return app


app = create_app()
