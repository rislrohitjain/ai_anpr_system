"""Dynamic hot-reloadable Model Manager for local ONNX model, OCR engine, and DB configs."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path
from typing import Any

import easyocr
import onnxruntime as ort

from app.config import BACKEND_ROOT, MONOREPO_ROOT, get_settings
from app.database import AsyncSessionLocal
from app.schemas import GuardrailsSchema, HyperparametersSchema, ModelConfigSchema
from app.sp_repository import StoredProcedureRepository


class ModelManager:
    """Manages local-only ONNX detector, EasyOCR reader, and PostgreSQL-synced runtime settings."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self.ort_session: ort.InferenceSession | None = None
        self.ort_input_name: str = "images"
        self.ort_input_shape: list[Any] = [1, 3, 640, 640]
        self.ocr_reader: easyocr.Reader | None = None
        self.resolved_model_path: str = ""

        settings = get_settings()
        self.model_config = ModelConfigSchema(
            config_name="default_indian_anpr_onnx",
            model_path=settings.DEFAULT_MODEL_PATH,
            ocr_engine="easyocr",
            local_llm_enabled=False,
            local_llm_model_name="",
            local_llm_endpoint="http://localhost:11434",
            is_active=True,
        )
        self.hyperparameters = HyperparametersSchema()
        self.guardrails = GuardrailsSchema()
        self._last_sync_monotonic: float = 0.0

    @staticmethod
    def resolve_model_path(raw_path: str) -> Path:
        """Resolve a model path relative to backend root or monorepo root."""
        candidate = Path(raw_path)
        if candidate.is_absolute():
            return candidate
        rel_backend = (BACKEND_ROOT / candidate).resolve()
        if rel_backend.exists():
            return rel_backend
        rel_root = (MONOREPO_ROOT / candidate).resolve()
        if rel_root.exists():
            return rel_root
        return rel_backend

    def _load_onnx_sync(self, model_path: Path) -> tuple[ort.InferenceSession, str, list[Any]]:
        if not model_path.exists():
            raise FileNotFoundError(f"ONNX model not found at {model_path}")
        providers = ort.get_available_providers()
        preferred = [p for p in ("CUDAExecutionProvider", "CPUExecutionProvider") if p in providers]
        if not preferred:
            preferred = ["CPUExecutionProvider"]
        session = ort.InferenceSession(str(model_path), providers=preferred)
        input_meta = session.get_inputs()[0]
        return session, input_meta.name, list(input_meta.shape)

    def _load_ocr_sync(self) -> easyocr.Reader:
        return easyocr.Reader(["en"], gpu=False, verbose=False)

    async def initialize(self) -> None:
        """Load active DB configuration, ONNX detector, and EasyOCR reader."""
        await self.reload_from_db(force_reload_weights=True)

    async def ensure_fresh_config(self, ttl_sec: float = 3.0) -> None:
        """Periodically sync config/hyperparameters/guardrails across worker processes."""
        if (time.monotonic() - self._last_sync_monotonic) < ttl_sec:
            return
        await self.reload_from_db(force_reload_weights=False)

    async def reload_from_db(self, force_reload_weights: bool = True) -> dict[str, Any]:
        """Fetch active model config, hyperparameters, and guardrails via SPs and hot-reload."""
        async with self._lock:
            async with AsyncSessionLocal() as session:
                db_model = await StoredProcedureRepository.get_active_model_config(session)
                db_hyper = await StoredProcedureRepository.get_hyperparameters(session)
                db_guard = await StoredProcedureRepository.get_guardrails(session)

            previous_path = self.resolved_model_path
            if db_model is not None:
                self.model_config = db_model
            if db_hyper is not None:
                self.hyperparameters = db_hyper
            if db_guard is not None:
                self.guardrails = db_guard

            resolved = self.resolve_model_path(self.model_config.model_path)
            self.resolved_model_path = str(resolved)

            if force_reload_weights or self.ort_session is None or str(resolved) != previous_path:
                if resolved.exists():
                    session_obj, inp_name, inp_shape = await asyncio.to_thread(
                        self._load_onnx_sync, resolved
                    )
                    self.ort_session = session_obj
                    self.ort_input_name = inp_name
                    self.ort_input_shape = inp_shape
                else:
                    self.ort_session = None

            if self.ocr_reader is None:
                self.ocr_reader = await asyncio.to_thread(self._load_ocr_sync)

            self._last_sync_monotonic = time.monotonic()
            return {
                "onnx_model_loaded": self.ort_session is not None,
                "onnx_model_path": self.resolved_model_path,
                "ocr_engine": self.model_config.ocr_engine,
                "local_llm_enabled": self.model_config.local_llm_enabled,
            }


model_manager = ModelManager()
