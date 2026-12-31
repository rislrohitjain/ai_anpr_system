"""Mobile + OTP Admin Authentication & Bearer Session Verification."""

from __future__ import annotations

import hashlib
import re
import secrets

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db_session
from app.schemas import AdminIdentity
from app.sp_repository import StoredProcedureRepository

bearer_scheme = HTTPBearer(auto_error=False)


def normalize_mobile_number(raw: str) -> str:
    """Normalize mobile input (e.g., '+91 98765-43210' -> '9876543210')."""
    digits = re.sub(r"\D", "", raw or "")
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    elif len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]

    if len(digits) < 10 or len(digits) > 15:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Enter a valid 10-to-15 digit mobile number.",
        )
    return digits


def hash_otp(mobile_number: str, otp_code: str) -> str:
    """Compute SHA-256 digest of mobile + OTP for secure DB comparison."""
    payload = f"{mobile_number}:{otp_code.strip()}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def generate_otp_code() -> str:
    """Generate a 6-digit numeric OTP."""
    return f"{secrets.randbelow(1_000_000):06d}"


def generate_session_token() -> str:
    """Generate a cryptographically random bearer session token."""
    return secrets.token_urlsafe(48)


async def require_admin_auth(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    session: AsyncSession = Depends(get_db_session),
) -> AdminIdentity:
    """FastAPI dependency enforcing an active Admin session via PostgreSQL SP."""
    if credentials is None or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Admin login required. Sign in with Mobile + OTP.",
        )

    admin = await StoredProcedureRepository.validate_admin_session(
        session, credentials.credentials
    )
    if admin is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Admin session expired or invalid. Please sign in again.",
        )
    return admin
