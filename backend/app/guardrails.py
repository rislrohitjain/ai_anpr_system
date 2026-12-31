"""Runtime input/output guardrails, sanitization, rate limiting, and plate validation."""

from __future__ import annotations

import re
import time
from collections import defaultdict, deque
from dataclasses import dataclass

from fastapi import HTTPException, status

from app.schemas import GuardrailsSchema

ALLOWED_IMAGE_MIMES = {
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "image/bmp",
}

ALLOWED_VIDEO_MIMES = {
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "video/x-msvideo",
    "video/x-matroska",
    "application/octet-stream",
}

INDIAN_STANDARD_REGEX = re.compile(r"^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{4}$")
INDIAN_BH_REGEX = re.compile(r"^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$")


@dataclass
class PlateGuardrailEvaluation:
    sanitized_plate: str
    accepted: bool
    is_flagged: bool
    guardrail_status: str
    reason: str | None = None


class GuardrailService:
    """Evaluates upload constraints, rate limits, regex rules, and confidence flags."""

    def __init__(self) -> None:
        self._rate_buckets: dict[str, deque[float]] = defaultdict(deque)
        self._recent_memory_plates: dict[str, float] = {}

    @staticmethod
    def sanitize_plate_text(raw_text: str) -> str:
        """Normalize OCR text to uppercase alphanumeric characters."""
        return re.sub(r"[^A-Z0-9]", "", (raw_text or "").upper())

    def enforce_rate_limit(self, client_key: str, rules: GuardrailsSchema) -> None:
        """Enforce sliding-window per-minute rate limit."""
        now = time.monotonic()
        bucket = self._rate_buckets[client_key]
        while bucket and now - bucket[0] > 60.0:
            bucket.popleft()

        if len(bucket) >= rules.rate_limit_per_min:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Rate limit exceeded ({rules.rate_limit_per_min} req/min).",
            )
        bucket.append(now)

    @staticmethod
    def validate_upload(
        content_type: str | None,
        size_bytes: int,
        rules: GuardrailsSchema,
        kind: str = "image",
    ) -> None:
        """Validate MIME type and dynamic max upload size from PostgreSQL guardrails."""
        max_bytes = rules.max_upload_size_mb * 1024 * 1024
        if size_bytes <= 0:
            raise HTTPException(status_code=400, detail="Uploaded file is empty.")
        if size_bytes > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"File exceeds guardrail limit of {rules.max_upload_size_mb} MB.",
            )

        mime = (content_type or "").lower().split(";")[0].strip()
        allowed = ALLOWED_IMAGE_MIMES if kind == "image" else ALLOWED_VIDEO_MIMES
        if mime and mime not in allowed:
            raise HTTPException(
                status_code=415,
                detail=f"Unsupported {kind} MIME type '{mime}'.",
            )

    def evaluate_plate(
        self,
        raw_text: str,
        confidence: float,
        rules: GuardrailsSchema,
    ) -> PlateGuardrailEvaluation:
        """Validate sanitized plate string against regex, length, strict Indian pattern, and confidence."""
        plate = self.sanitize_plate_text(raw_text)
        if not plate:
            return PlateGuardrailEvaluation(
                sanitized_plate="",
                accepted=False,
                is_flagged=True,
                guardrail_status="REJECTED_EMPTY",
                reason="OCR produced no alphanumeric characters.",
            )

        if len(plate) < rules.min_plate_length or len(plate) > rules.max_plate_length:
            return PlateGuardrailEvaluation(
                sanitized_plate=plate,
                accepted=False,
                is_flagged=True,
                guardrail_status="REJECTED_LENGTH",
                reason=(
                    f"Length {len(plate)} outside [{rules.min_plate_length}, "
                    f"{rules.max_plate_length}]."
                ),
            )

        try:
            allowed_pattern = re.compile(rules.allowed_regex)
        except re.error:
            allowed_pattern = re.compile(r"^[A-Z0-9]+$")

        if not allowed_pattern.match(plate):
            return PlateGuardrailEvaluation(
                sanitized_plate=plate,
                accepted=False,
                is_flagged=True,
                guardrail_status="REJECTED_REGEX",
                reason=f"Did not match allowed regex {rules.allowed_regex}.",
            )

        is_flagged = False
        guardrail_status = "PASSED"
        reasons: list[str] = []

        if rules.indian_plate_strict_mode:
            matches_indian = bool(
                INDIAN_STANDARD_REGEX.match(plate) or INDIAN_BH_REGEX.match(plate)
            )
            if not matches_indian:
                is_flagged = True
                guardrail_status = "FLAGGED_FORMAT"
                reasons.append("Does not match strict Indian RTO / BH pattern.")

        if confidence < rules.auto_flag_low_conf_below:
            is_flagged = True
            guardrail_status = (
                "FLAGGED_LOW_CONF" if guardrail_status == "PASSED" else f"{guardrail_status}_LOW_CONF"
            )
            reasons.append(
                f"Confidence {confidence:.2f} below threshold {rules.auto_flag_low_conf_below:.2f}."
            )

        return PlateGuardrailEvaluation(
            sanitized_plate=plate,
            accepted=True,
            is_flagged=is_flagged,
            guardrail_status=guardrail_status[:30],
            reason="; ".join(reasons) if reasons else None,
        )

    def is_memory_duplicate(self, plate_number: str, window_sec: int) -> bool:
        """Fast in-process duplicate filter for burst WebSocket/video frames."""
        if window_sec <= 0:
            return False
        now = time.monotonic()
        last_seen = self._recent_memory_plates.get(plate_number)
        if last_seen is not None and (now - last_seen) < window_sec:
            return True
        return False

    def mark_seen(self, plate_number: str) -> None:
        self._recent_memory_plates[plate_number] = time.monotonic()
