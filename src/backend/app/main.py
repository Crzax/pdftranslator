"""FastAPI application factory."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app import translation
from app.auth import session as auth
from app.config import get_settings
from app.db import enforce_env_admin, engine, init_db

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
    await enforce_env_admin()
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
        """Gate every /api route behind a valid user session."""
        path = request.url.path
        if (
            path.startswith("/api/")
            and not path.startswith(auth.PUBLIC_PREFIXES)
            and auth.request_user_id(request) is None
        ):
            return JSONResponse({"detail": "请先登录"}, status_code=401)
        return await call_next(request)

    @app.middleware("http")
    async def guard_host(request: Request, call_next):
        """Reject a Host header that is not the configured public host.

        Prevents DNS-rebinding and drive-by requests aimed at an internal host.
        Only active when PUBLIC_URL is set. Loopback and the container's own name
        are always allowed — they are only reachable from inside the stack
        (nginx reverse proxy, health checks) and are not a rebinding vector.
        """
        allowed = get_settings().allowed_hosts
        if allowed:
            host = (request.headers.get("host") or "").strip().lower()
            local = ("127.0.0.1", "localhost", "backend")
            if host not in allowed and not host.startswith(local):
                return JSONResponse({"detail": "禁止访问"}, status_code=403)
        return await call_next(request)

    # Imported here so `create_app` stays the single wiring point.
    from app.api import admin, annotations, assistant, documents, translate, vocabulary
    from app.api import auth as auth_router

    app.include_router(auth_router.router)
    app.include_router(admin.router)
    app.include_router(documents.router)
    app.include_router(translate.router)
    app.include_router(vocabulary.router)
    app.include_router(annotations.router)
    app.include_router(assistant.router)

    @app.get("/api/health", tags=["meta"])
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    return app


app = create_app()
