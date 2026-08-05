"""Register, login, logout and session status."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import auth
from app.db import get_session
from app.models import User

router = APIRouter(prefix="/api/auth", tags=["auth"])


class CredentialsIn(BaseModel):
    username: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_.-]+$")
    password: str = Field(min_length=6, max_length=256)


class AuthStatusOut(BaseModel):
    required: bool = True
    authenticated: bool


async def _find_user(session: AsyncSession, username: str) -> User | None:
    return await session.scalar(select(User).where(User.username == username))


def _session(user: User, response: Response) -> None:
    auth.set_session_cookie(response, auth.issue_token(user.id))


@router.get("/status", response_model=AuthStatusOut)
async def status(request: Request) -> AuthStatusOut:
    """Whether this request already has a valid session."""
    return AuthStatusOut(required=True, authenticated=auth.request_user_id(request) is not None)


@router.post("/register", response_model=AuthStatusOut, status_code=201)
async def register(
    payload: CredentialsIn, response: Response, session: AsyncSession = Depends(get_session)
) -> AuthStatusOut:
    username = payload.username.strip()
    if await _find_user(session, username):
        raise HTTPException(status_code=409, detail="用户名已被占用")
    user = User(username=username, password_hash=auth.hash_password(payload.password))
    session.add(user)
    await session.commit()
    await session.refresh(user)
    _session(user, response)
    return AuthStatusOut(required=True, authenticated=True)


@router.post("/login", response_model=AuthStatusOut)
async def login(
    payload: CredentialsIn, response: Response, session: AsyncSession = Depends(get_session)
) -> AuthStatusOut:
    user = await _find_user(session, payload.username.strip())
    if user is None or not auth.check_password(payload.password, user.password_hash):
        raise HTTPException(status_code=401, detail="用户名或密码错误")
    _session(user, response)
    return AuthStatusOut(required=True, authenticated=True)


@router.post("/logout", status_code=204)
async def logout(response: Response) -> None:
    auth.clear_session_cookie(response)
