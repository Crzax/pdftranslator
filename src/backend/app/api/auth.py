"""Register, login, logout, session status, email verification & password reset."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import captcha
from app.auth import codes as authcodes
from app.auth import session as auth
from app.config import get_settings
from app.db import get_session
from app.dependencies import CurrentUser
from app.models import GlobalConfig, User
from app.services import emailing

router = APIRouter(prefix="/api/auth", tags=["auth"])


class CredentialsIn(BaseModel):
    username: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_.-]+$")
    password: str = Field(min_length=6, max_length=256)


class RegisterIn(CredentialsIn):
    # When SMTP is configured, registration requires a verified email.
    email: str = Field(default="", max_length=255)
    code: str = Field(default="", max_length=10)
    # Human-check before creating an account (defense in depth; the email
    # request-code is already gated, so this mostly guards direct registration
    # when SMTP is off).
    challenge_id: int | None = Field(default=None, ge=1)
    answer: str = Field(default="", max_length=16)


class EmailIn(BaseModel):
    email: str = Field(min_length=3, max_length=255)
    # The arithmetic human-check: the challenge the client solved, and its
    # answer. Required to actually send the email (see request-code).
    challenge_id: int | None = Field(default=None, ge=1)
    answer: str = Field(default="", max_length=16)


class ResetRequestIn(EmailIn):
    # Password reset emails are gated too: `/forgot` would otherwise be a
    # vector for flooding a known address.
    challenge_id: int | None = Field(default=None, ge=1)
    answer: str = Field(default="", max_length=16)


class ResetConfirmIn(BaseModel):
    token: str = Field(min_length=10, max_length=256)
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


async def _require_challenge(session: AsyncSession, challenge_id: int | None, answer: str) -> None:
    """Verify the arithmetic human-check, rejecting scripts that skip it."""
    if challenge_id is None:
        raise HTTPException(status_code=400, detail="缺少人机验证")
    if not await captcha.verify_challenge(session, challenge_id, answer):
        raise HTTPException(status_code=400, detail="人机验证失败，请重试")


async def _promote_or_create_admin(session: AsyncSession, username: str, password: str) -> User:
    """Bootstrap an admin account from env credentials.

    The password from env is only used to create a brand-new account. An
    existing admin's password is left alone so `change-password` keeps working —
    otherwise the env value would silently overwrite whatever the user set.
    """
    user = await _find_user(session, username)
    if user is None:
        user = User(username=username, password_hash=auth.hash_password(password), role="admin")
        session.add(user)
    else:
        user.role = "admin"
        user.is_active = True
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


@router.get("/captcha")
async def get_captcha(session: AsyncSession = Depends(get_session)):
    """Issue an arithmetic human-check for the client to solve.

    Returns `{ challenge_id, expression }`; the answer is only ever compared
    against a stored hash on the server, so a script cannot fabricate one.
    """
    return await captcha.issue_challenge(session)


@router.post("/request-code", status_code=204)
async def request_code(payload: EmailIn, session: AsyncSession = Depends(get_session)) -> None:
    """Send a signup verification code to an email address (SMTP required).

    Gated by the arithmetic human-check: without a correct answer this endpoint
    would be a free way for a script to fire emails at arbitrary addresses.
    """
    if not emailing.smtp_configured():
        raise HTTPException(status_code=503, detail="邮件服务未配置")
    await _require_challenge(session, payload.challenge_id, payload.answer)
    code = await authcodes.issue_code(session, payload.email.strip().lower(), "signup")
    await emailing.send_mail(
        payload.email.strip(),
        "【PDF 翻译阅读器】注册验证码",
        f"你的注册验证码是：{code}\n10 分钟内有效。如果不是你本人操作，请忽略本邮件。",
    )


@router.post("/register", response_model=AuthStatusOut, status_code=201)
async def register(
    payload: RegisterIn, response: Response, session: AsyncSession = Depends(get_session)
) -> AuthStatusOut:
    username = payload.username.strip()
    # Admin bootstrapping: create the env-configured admin even when registration
    # is closed — but only while that account does not already exist. Once it
    # exists it is a normal user, so its password stays whatever change-password
    # set (the env value would otherwise silently overwrite it).
    admin = await _admin_credentials(session)
    if admin and username == admin[0]:
        existing = await _find_user(session, username)
        if existing is None:
            user = await _promote_or_create_admin(session, username, admin[1])
            _session(user, response)
            return AuthStatusOut(required=True, authenticated=True, is_admin=True)

    global_config = await session.get(GlobalConfig, 1)
    if global_config is not None and not global_config.registration_open:
        raise HTTPException(status_code=403, detail="注册已关闭")
    if await _find_user(session, username):
        raise HTTPException(status_code=409, detail="用户名已被占用")

    # The arithmetic human-check guards registration itself, not just the
    # verification email: with SMTP off this is the only thing stopping a
    # script from creating accounts in bulk.
    await _require_challenge(session, payload.challenge_id, payload.answer)

    # When SMTP is on, self-signup requires a verified email.
    if emailing.smtp_configured():
        if not payload.email or not payload.code:
            raise HTTPException(status_code=400, detail="请填写邮箱并输入验证码")
        if not await authcodes.verify_code(
            session, payload.email.strip().lower(), "signup", payload.code
        ):
            raise HTTPException(status_code=400, detail="验证码无效或已过期")

    email = payload.email.strip().lower()
    # An email can be bound to only one account — keeps password-reset unambiguous.
    if email and await session.scalar(select(User).where(User.email == email)):
        raise HTTPException(status_code=409, detail="该邮箱已被注册")

    user = User(
        username=username,
        password_hash=auth.hash_password(payload.password),
        email=payload.email.strip().lower(),
        email_verified=bool(payload.email),
    )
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
    user = await _find_user(session, username)
    if user is None:
        # Bootstrap: create the admin account from env on the very first login.
        admin = await _admin_credentials(session)
        if admin and username == admin[0]:
            user = await _promote_or_create_admin(session, username, admin[1])
            _session(user, response)
            return AuthStatusOut(required=True, authenticated=True, is_admin=True)
        raise HTTPException(status_code=401, detail="用户名或密码错误")

    # The password is always verified against the database — for the admin too,
    # otherwise any password (or none) would log in and a password the user set
    # via change-password would never take effect.
    if not user.is_active or not auth.check_password(payload.password, user.password_hash):
        raise HTTPException(status_code=401, detail="用户名或密码错误")

    # Matching the env bootstrap credentials promotes the account to admin on
    # login, without touching its password.
    admin = await _admin_credentials(session)
    if admin and username == admin[0]:
        user = await _promote_or_create_admin(session, username, admin[1])
    _session(user, response)
    return AuthStatusOut(required=True, authenticated=True, is_admin=user.role == "admin")


@router.post("/logout", status_code=204)
async def logout(response: Response) -> None:
    auth.clear_session_cookie(response)


class ChangePasswordIn(BaseModel):
    old_password: str = Field(min_length=1, max_length=256)
    new_password: str = Field(min_length=6, max_length=256)


@router.post("/change-password", status_code=204)
async def change_password(
    payload: ChangePasswordIn,
    user: CurrentUser = None,
    session: AsyncSession = Depends(get_session),
) -> None:
    """Change the logged-in account's password, verifying the current one first."""
    if not auth.check_password(payload.old_password, user.password_hash):
        raise HTTPException(status_code=401, detail="原密码不正确")
    user.password_hash = auth.hash_password(payload.new_password)
    await session.commit()


@router.post("/forgot", status_code=204)
async def forgot(payload: ResetRequestIn, session: AsyncSession = Depends(get_session)) -> None:
    """Email a password-reset link to the account bound to this address."""
    if not emailing.smtp_configured():
        raise HTTPException(status_code=503, detail="邮件服务未配置")
    # Gated like request-code: reset mails would otherwise be a spam vector.
    await _require_challenge(session, payload.challenge_id, payload.answer)
    email = payload.email.strip().lower()
    user = await session.scalar(select(User).where(User.email == email))
    if user is None:
        # Never reveal which addresses have accounts; just pretend to send.
        return
    token = await authcodes.issue_reset(session, user.id)
    origin = get_settings().public_origin
    link = f"{origin}/reset?token={token}" if origin else token
    await emailing.send_mail(
        email,
        "【PDF 翻译阅读器】重置密码",
        f"请用以下链接重置密码：{link}\n30 分钟内有效。",
    )


@router.post("/reset", response_model=AuthStatusOut)
async def reset(
    payload: ResetConfirmIn, response: Response, session: AsyncSession = Depends(get_session)
) -> AuthStatusOut:
    """Complete a password reset with the emailed token."""
    user_id = await authcodes.consume_reset(session, payload.token)
    if user_id is None:
        raise HTTPException(status_code=400, detail="链接无效或已过期")
    user = await session.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=400, detail="链接无效或已过期")
    user.password_hash = auth.hash_password(payload.password)
    await session.commit()
    _session(user, response)
    return AuthStatusOut(required=True, authenticated=True, is_admin=user.role == "admin")
