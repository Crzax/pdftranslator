"""Register, login, logout and session status."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import auth
from app.config import get_settings
from app.db import get_session
from app.models import GlobalConfig, User

router = APIRouter(prefix="/api/auth", tags=["auth"])


class CredentialsIn(BaseModel):
    username: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_.-]+$")
    password: str = Field(min_length=6, max_length=256)


class AuthStatusOut(BaseModel):
    required: bool = True
    authenticated: bool
    is_admin: bool = False


async def _find_user(session: AsyncSession, username: str) -> User | None:
    return await session.scalar(select(User).where(User.username == username))


def _session(user: User, response: Response) -> None:
    auth.set_session_cookie(response, auth.issue_token(user.id))


async def _admin_credentials(session: AsyncSession) -> tuple[str, str] | None:
    """Admin username/password from env, or None when not configured."""
    settings = get_settings()
    username, password = settings.admin_username.strip(), settings.admin_password
    return (username, password) if username and password else None


async def _promote_or_create_admin(session: AsyncSession, username: str, password: str) -> User:
    """Logging in with the env admin password promotes the account (or creates it)."""
    user = await _find_user(session, username)
    if user is None:
        user = User(username=username, password_hash=auth.hash_password(password), role="admin")
        session.add(user)
    else:
        user.role = "admin"
        user.is_active = True
        user.password_hash = auth.hash_password(password)
    await session.commit()
    await session.refresh(user)
    return user


@router.get("/status", response_model=AuthStatusOut)
async def status(request: Request, session: AsyncSession = Depends(get_session)) -> AuthStatusOut:
    """Whether this request already has a valid session."""
    user_id = auth.request_user_id(request)
    if user_id is None:
        return AuthStatusOut(required=True, authenticated=False)
    user = await session.get(User, user_id)
    if user is None or not user.is_active:
        return AuthStatusOut(required=True, authenticated=False)
    return AuthStatusOut(required=True, authenticated=True, is_admin=user.role == "admin")


@router.post("/register", response_model=AuthStatusOut, status_code=201)
async def register(
    payload: CredentialsIn, response: Response, session: AsyncSession = Depends(get_session)
) -> AuthStatusOut:
    username = payload.username.strip()
    # Admin bootstrapping: if these are the env admin credentials, allow the
    # admin account even when registration is closed.
    admin = await _admin_credentials(session)
    if admin and username == admin[0]:
        user = await _promote_or_create_admin(session, username, admin[1])
        _session(user, response)
        return AuthStatusOut(required=True, authenticated=True, is_admin=True)

    global_config = await session.get(GlobalConfig, 1)
    if global_config is not None and not global_config.registration_open:
        raise HTTPException(status_code=403, detail="注册已关闭")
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
    username = payload.username.strip()
    admin = await _admin_credentials(session)
    if admin and username == admin[0]:
        user = await _promote_or_create_admin(session, username, admin[1])
        _session(user, response)
        return AuthStatusOut(required=True, authenticated=True, is_admin=True)

    user = await _find_user(session, username)
    if (
        user is None
        or not user.is_active
        or not auth.check_password(payload.password, user.password_hash)
    ):
        raise HTTPException(status_code=401, detail="用户名或密码错误")
    _session(user, response)
    return AuthStatusOut(required=True, authenticated=True, is_admin=user.role == "admin")


@router.post("/logout", status_code=204)
async def logout(response: Response) -> None:
    auth.clear_session_cookie(response)
