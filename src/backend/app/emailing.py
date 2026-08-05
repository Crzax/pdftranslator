"""Outbound email via SMTP (registration codes, password reset).

Wraps stdlib `smtplib` and runs the blocking send in a thread so the event loop
is never blocked. When SMTP is unconfigured the functions fail fast with a
clear error so callers can degrade to a fallback.
"""

from __future__ import annotations

import asyncio
import smtplib
import ssl
from email.message import EmailMessage

from app.config import get_settings


class MailError(Exception):
    """Raised when the SMTP server rejects or is unreachable."""


def _tls_context(settings) -> ssl.SSLContext:
    """Permissive context; QQ and many providers use a private CA."""
    context = ssl.create_default_context()
    if not settings.smtp_tls_reject_unauth:
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
    return context


def _send_sync(settings, to: str, subject: str, text: str) -> None:
    if not settings.smtp_host or not settings.smtp_user:
        raise MailError("SMTP 未配置")
    message = EmailMessage()
    message["Subject"] = subject
    message["From"] = f"{settings.smtp_name} <{settings.smtp_from or settings.smtp_user}>"
    message["To"] = to
    message.set_content(text)

    # QQ and most providers require STARTTLS on port 587; `smtp_secure` selects
    # implicit TLS on 465 instead.
    context = _tls_context(settings)
    if settings.smtp_secure:
        smtp = smtplib.SMTP_SSL(settings.smtp_host, settings.smtp_port, timeout=15, context=context)
    else:
        smtp = smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=15)
        smtp.starttls(context=context)
    try:
        smtp.login(settings.smtp_user, settings.smtp_pass)
        smtp.send_message(message)
    finally:
        smtp.quit()


async def send_mail(to: str, subject: str, text: str) -> None:
    settings = get_settings()
    await asyncio.to_thread(_send_sync, settings, to, subject, text)


def smtp_configured() -> bool:
    settings = get_settings()
    return bool(settings.smtp_host and settings.smtp_user)
