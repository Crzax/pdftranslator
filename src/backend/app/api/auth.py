"""Login, logout and session status."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from app import auth
from app.config import get_settings

router = APIRouter(prefix="/api/auth", tags=["auth"])


class LoginIn(BaseModel):
    password: str = Field(min_length=1, max_length=256)


class AuthStatusOut(BaseModel):
    #: False when no password is configured — the UI then skips the login screen.
    required: bool
    authenticated: bool


@router.get("/status", response_model=AuthStatusOut)
async def status(request: Request) -> AuthStatusOut:
    """Whether a login is required, and whether this request already has one."""
    password = get_settings().app_password
    return AuthStatusOut(
        required=auth.is_enabled(password),
        authenticated=auth.request_is_authenticated(request, password),
    )


@router.post("/login", response_model=AuthStatusOut)
async def login(payload: LoginIn, response: Response) -> AuthStatusOut:
    password = get_settings().app_password
    if not auth.is_enabled(password):
        return AuthStatusOut(required=False, authenticated=True)

    if not auth.check_password(payload.password, password):
        raise HTTPException(status_code=401, detail="密码错误")

    response.set_cookie(
        auth.COOKIE_NAME,
        auth.issue_token(password),
        max_age=auth.SESSION_MAX_AGE,
        httponly=True,
        samesite="lax",
        # Not marked Secure: many self-hosted deployments are plain HTTP, and a
        # Secure cookie would silently never be stored there. Put the app behind
        # HTTPS and the cookie is protected in transit regardless.
    )
    return AuthStatusOut(required=True, authenticated=True)


@router.post("/logout", status_code=204)
async def logout(response: Response) -> None:
    response.delete_cookie(auth.COOKIE_NAME, httponly=True, samesite="lax")
