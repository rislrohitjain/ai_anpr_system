"""Application configuration loaded from environment variables and .env."""

from __future__ import annotations

import socket
from functools import lru_cache
from pathlib import Path
from urllib.parse import quote_plus

from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_ROOT = Path(__file__).resolve().parent.parent
MONOREPO_ROOT = BACKEND_ROOT.parent


def detect_local_ip() -> str:
    """Detect the primary reachable LAN IPv4 address of this host."""
    try:
        for ip in socket.gethostbyname_ex(socket.gethostname())[2]:
            if ip.startswith("192.168."):
                return ip
    except OSError:
        pass
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        ip = sock.getsockname()[0]
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    finally:
        sock.close()
    return "192.168.137.1"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(BACKEND_ROOT / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    APP_NAME: str = "ai_anpr_system"

    SERVER_HOST: str = "192.168.137.1"

    POSTGRES_HOST: str = "127.0.0.1"
    POSTGRES_PORT: int = 5432
    POSTGRES_USER: str = "postgres"
    POSTGRES_PASSWORD: str = "Admin@123"
    POSTGRES_DB: str = "anpr_system"

    API_PORT: int = 7002
    WS_PORT: int = 7004
    ML_SERVICE_PORT: int = 7005

    DEFAULT_MODEL_PATH: str = "../ml_pipeline/weights/plate_detector.onnx"
    UPLOAD_DIR: str = "uploads"
    CORS_ORIGINS: str = "*"

    OTP_TTL_SEC: int = 300
    SESSION_TTL_HOURS: int = 24
    OTP_DEV_PREVIEW: bool = True

    @property
    def resolved_server_host(self) -> str:
        raw = (self.SERVER_HOST or "").strip()
        if not raw or raw.lower() in {"auto", "localhost", "127.0.0.1", "0.0.0.0"}:
            return detect_local_ip()
        return raw

    @property
    def database_url(self) -> str:
        user = quote_plus(self.POSTGRES_USER)
        password = quote_plus(self.POSTGRES_PASSWORD)
        return (
            f"postgresql+asyncpg://{user}:{password}"
            f"@{self.POSTGRES_HOST}:{self.POSTGRES_PORT}/{self.POSTGRES_DB}"
        )

    @property
    def upload_path(self) -> Path:
        p = Path(self.UPLOAD_DIR)
        if not p.is_absolute():
            p = BACKEND_ROOT / p
        p.mkdir(parents=True, exist_ok=True)
        return p

    @property
    def cors_origins_list(self) -> list[str]:
        raw = self.CORS_ORIGINS.strip()
        if raw == "*" or not raw:
            return ["*"]
        return [item.strip() for item in raw.split(",") if item.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()
