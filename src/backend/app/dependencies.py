"""Shared FastAPI dependencies."""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import session as auth
from app.db import get_session
from app.models import GlobalConfig, User
from app.user_config import set_user_config


async def get_current_user(request: Request, session: AsyncSession = Depends(get_session)) -> User:
    user_id = auth.request_user_id(request)
    if user_id is None:
        raise HTTPException(status_code=401, detail="请先登录")
    user = await session.get(User, user_id)
    if user is None or not user.is_active:
        raise HTTPException(status_code=401, detail="请先登录")
    # Install the user's settings on a contextvar so services and background
    # tasks (which copy the context) resolve per-user AI config. Admins need the
    # global config as their fallback.
    global_config = await session.get(GlobalConfig, 1)
    set_user_config(user, global_config)
    return user


#: The current user for authenticated routes.
CurrentUser = Annotated[User, Depends(get_current_user)]
