"""Async repository calling PostgreSQL Stored Procedures (sp_*) exclusively."""

from __future__ import annotations

import json
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas import (
    AdminIdentity,
    AdminUserRecord,
    AuditLogRecord,
    DashboardStatsResponse,
    DetectedPlateRecord,
    GuardrailsSchema,
    GuardrailsUpdate,
    HyperparametersSchema,
    HyperparametersUpdate,
    ModelConfigSchema,
    ModelConfigUpdate,
)


class StoredProcedureRepository:
    """All database CRUD and analytics operations backed by PostgreSQL SPs."""

    @staticmethod
    async def insert_detected_plate(
        session: AsyncSession,
        plate_number: str,
        confidence: float,
        camera_source: str,
        input_type: str,
        is_flagged: bool,
        guardrail_status: str,
    ) -> DetectedPlateRecord:
        stmt = text(
            """
            SELECT * FROM sp_insert_detected_plate(
                :p_plate_number,
                :p_confidence,
                :p_camera_source,
                :p_input_type,
                :p_is_flagged,
                :p_guardrail_status
            )
            """
        )
        res = await session.execute(
            stmt,
            {
                "p_plate_number": plate_number,
                "p_confidence": float(confidence),
                "p_camera_source": camera_source,
                "p_input_type": input_type,
                "p_is_flagged": bool(is_flagged),
                "p_guardrail_status": guardrail_status,
            },
        )
        row = res.mappings().one()
        await session.commit()
        return DetectedPlateRecord(**dict(row))

    @staticmethod
    async def check_recent_duplicate(
        session: AsyncSession,
        plate_number: str,
        window_sec: int,
    ) -> bool:
        stmt = text("SELECT sp_check_recent_duplicate(:p_plate_number, :p_window_sec) AS is_dup")
        res = await session.execute(
            stmt,
            {"p_plate_number": plate_number, "p_window_sec": int(window_sec)},
        )
        return bool(res.scalar() or False)

    @staticmethod
    async def get_plates(
        session: AsyncSession,
        search: str | None = None,
        input_type: str | None = None,
        limit: int = 50,
        offset: int = 0,
        guardrail_status: str | None = None,
    ) -> tuple[list[DetectedPlateRecord], int]:
        stmt = text(
            """
            SELECT * FROM sp_get_plates(
                :p_search,
                :p_input_type,
                :p_limit,
                :p_offset,
                :p_guardrail_status
            )
            """
        )
        res = await session.execute(
            stmt,
            {
                "p_search": search,
                "p_input_type": input_type,
                "p_limit": limit,
                "p_offset": offset,
                "p_guardrail_status": guardrail_status,
            },
        )
        rows = res.mappings().all()
        if not rows:
            return [], 0
        total_count = int(rows[0]["total_count"])
        items = [
            DetectedPlateRecord(
                id=r["id"],
                plate_number=r["plate_number"],
                confidence=r["confidence"],
                camera_source=r["camera_source"],
                input_type=r["input_type"],
                is_flagged=r["is_flagged"],
                guardrail_status=r["guardrail_status"],
                detected_at=r["detected_at"],
            )
            for r in rows
        ]
        return items, total_count

    @staticmethod
    async def delete_plate(session: AsyncSession, plate_id: int) -> bool:
        stmt = text("SELECT sp_delete_plate(:p_plate_id) AS deleted")
        res = await session.execute(stmt, {"p_plate_id": plate_id})
        deleted = bool(res.scalar() or False)
        await session.commit()
        return deleted

    @staticmethod
    async def get_active_model_config(session: AsyncSession) -> ModelConfigSchema | None:
        stmt = text("SELECT * FROM sp_get_active_model_config()")
        res = await session.execute(stmt)
        row = res.mappings().first()
        return ModelConfigSchema(**dict(row)) if row else None

    @staticmethod
    async def update_model_config(
        session: AsyncSession,
        payload: ModelConfigUpdate,
    ) -> ModelConfigSchema:
        stmt = text(
            """
            SELECT * FROM sp_update_model_config(
                :p_config_name,
                :p_model_path,
                :p_base_model_path,
                :p_ocr_engine,
                :p_deployment_target,
                :p_export_format,
                :p_cloud_endpoint,
                :p_local_llm_enabled,
                :p_local_llm_model_name,
                :p_local_llm_endpoint
            )
            """
        )
        res = await session.execute(
            stmt,
            {
                "p_config_name": payload.config_name,
                "p_model_path": payload.model_path,
                "p_base_model_path": payload.base_model_path,
                "p_ocr_engine": payload.ocr_engine,
                "p_deployment_target": payload.deployment_target,
                "p_export_format": payload.export_format,
                "p_cloud_endpoint": payload.cloud_endpoint,
                "p_local_llm_enabled": payload.local_llm_enabled,
                "p_local_llm_model_name": payload.local_llm_model_name,
                "p_local_llm_endpoint": payload.local_llm_endpoint,
            },
        )
        row = res.mappings().one()
        await session.commit()
        return ModelConfigSchema(**dict(row))

    @staticmethod
    async def get_hyperparameters(session: AsyncSession) -> HyperparametersSchema | None:
        stmt = text("SELECT * FROM sp_get_hyperparameters()")
        res = await session.execute(stmt)
        row = res.mappings().first()
        return HyperparametersSchema(**dict(row)) if row else None

    @staticmethod
    async def update_hyperparameters(
        session: AsyncSession,
        payload: HyperparametersUpdate,
    ) -> HyperparametersSchema:
        stmt = text(
            """
            SELECT * FROM sp_update_hyperparameters(
                :p_conf_threshold,
                :p_iou_threshold,
                :p_imgsz,
                :p_frame_skip,
                :p_dedupe_window_sec,
                :p_ocr_min_confidence,
                :p_max_detections,
                :p_rotation_correction
            )
            """
        )
        res = await session.execute(
            stmt,
            {
                "p_conf_threshold": payload.conf_threshold,
                "p_iou_threshold": payload.iou_threshold,
                "p_imgsz": payload.imgsz,
                "p_frame_skip": payload.frame_skip,
                "p_dedupe_window_sec": payload.dedupe_window_sec,
                "p_ocr_min_confidence": payload.ocr_min_confidence,
                "p_max_detections": payload.max_detections,
                "p_rotation_correction": payload.rotation_correction,
            },
        )
        row = res.mappings().one()
        await session.commit()
        return HyperparametersSchema(**dict(row))

    @staticmethod
    async def get_guardrails(session: AsyncSession) -> GuardrailsSchema | None:
        stmt = text("SELECT * FROM sp_get_guardrails()")
        res = await session.execute(stmt)
        row = res.mappings().first()
        return GuardrailsSchema(**dict(row)) if row else None

    @staticmethod
    async def update_guardrails(
        session: AsyncSession,
        payload: GuardrailsUpdate,
    ) -> GuardrailsSchema:
        stmt = text(
            """
            SELECT * FROM sp_update_guardrails(
                :p_min_plate_length,
                :p_max_plate_length,
                :p_allowed_regex,
                :p_indian_plate_strict_mode,
                :p_block_duplicate_within_sec,
                :p_max_upload_size_mb,
                :p_auto_flag_low_conf_below,
                :p_rate_limit_per_min
            )
            """
        )
        res = await session.execute(
            stmt,
            {
                "p_min_plate_length": payload.min_plate_length,
                "p_max_plate_length": payload.max_plate_length,
                "p_allowed_regex": payload.allowed_regex,
                "p_indian_plate_strict_mode": payload.indian_plate_strict_mode,
                "p_block_duplicate_within_sec": payload.block_duplicate_within_sec,
                "p_max_upload_size_mb": payload.max_upload_size_mb,
                "p_auto_flag_low_conf_below": payload.auto_flag_low_conf_below,
                "p_rate_limit_per_min": payload.rate_limit_per_min,
            },
        )
        row = res.mappings().one()
        await session.commit()
        return GuardrailsSchema(**dict(row))

    @staticmethod
    async def log_audit(
        session: AsyncSession,
        action: str,
        details: dict[str, Any] | None = None,
    ) -> None:
        stmt = text("SELECT * FROM sp_log_audit(:p_action, CAST(:p_details AS jsonb))")
        await session.execute(
            stmt,
            {
                "p_action": action,
                "p_details": json.dumps(details or {}),
            },
        )
        await session.commit()

    @staticmethod
    async def get_audit_logs(
        session: AsyncSession,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[AuditLogRecord], int]:
        stmt = text("SELECT * FROM sp_get_audit_logs(:p_limit, :p_offset)")
        res = await session.execute(stmt, {"p_limit": limit, "p_offset": offset})
        rows = res.mappings().all()
        if not rows:
            return [], 0
        total_count = int(rows[0]["total_count"])
        items = [
            AuditLogRecord(
                id=r["id"],
                action=r["action"],
                details=r["details"] if isinstance(r["details"], dict) else json.loads(r["details"] or "{}"),
                created_at=r["created_at"],
            )
            for r in rows
        ]
        return items, total_count

    @staticmethod
    async def get_dashboard_stats(session: AsyncSession) -> DashboardStatsResponse:
        stmt = text("SELECT * FROM sp_get_dashboard_stats()")
        res = await session.execute(stmt)
        row = res.mappings().one()
        breakdown_raw = row["breakdown_by_type"]
        if isinstance(breakdown_raw, str):
            breakdown = json.loads(breakdown_raw)
        else:
            breakdown = dict(breakdown_raw or {})
        return DashboardStatsResponse(
            total_detections=int(row["total_detections"]),
            flagged_detections=int(row["flagged_detections"]),
            detections_today=int(row["detections_today"]),
            avg_confidence=float(row["avg_confidence"]),
            unique_plates=int(row["unique_plates"]),
            breakdown_by_type={str(k): int(v) for k, v in breakdown.items()},
        )

    @staticmethod
    async def get_admin_by_mobile(
        session: AsyncSession,
        mobile_number: str,
    ) -> AdminUserRecord | None:
        stmt = text("SELECT * FROM sp_get_admin_by_mobile(:p_mobile_number)")
        res = await session.execute(stmt, {"p_mobile_number": mobile_number})
        row = res.mappings().first()
        return AdminUserRecord(**dict(row)) if row else None

    @staticmethod
    async def create_admin_otp(
        session: AsyncSession,
        mobile_number: str,
        otp_hash: str,
        ttl_sec: int,
    ) -> dict[str, Any]:
        stmt = text("SELECT * FROM sp_create_admin_otp(:p_mobile_number, :p_otp_hash, :p_ttl_sec)")
        res = await session.execute(
            stmt,
            {
                "p_mobile_number": mobile_number,
                "p_otp_hash": otp_hash,
                "p_ttl_sec": ttl_sec,
            },
        )
        row = res.mappings().one()
        await session.commit()
        return dict(row)

    @staticmethod
    async def verify_admin_otp(
        session: AsyncSession,
        mobile_number: str,
        otp_hash: str,
        session_token: str,
        session_ttl_hours: int,
    ) -> dict[str, Any]:
        stmt = text(
            """
            SELECT * FROM sp_verify_admin_otp(
                :p_mobile_number,
                :p_otp_hash,
                :p_session_token,
                :p_session_ttl_hours
            )
            """
        )
        res = await session.execute(
            stmt,
            {
                "p_mobile_number": mobile_number,
                "p_otp_hash": otp_hash,
                "p_session_token": session_token,
                "p_session_ttl_hours": session_ttl_hours,
            },
        )
        row = res.mappings().one()
        await session.commit()
        return dict(row)

    @staticmethod
    async def validate_admin_session(
        session: AsyncSession,
        session_token: str,
    ) -> AdminIdentity | None:
        stmt = text("SELECT * FROM sp_validate_admin_session(:p_session_token)")
        res = await session.execute(stmt, {"p_session_token": session_token})
        row = res.mappings().first()
        return AdminIdentity(**dict(row)) if row else None

    @staticmethod
    async def revoke_admin_session(session: AsyncSession, session_token: str) -> bool:
        stmt = text("SELECT sp_revoke_admin_session(:p_session_token) AS revoked")
        res = await session.execute(stmt, {"p_session_token": session_token})
        revoked = bool(res.scalar() or False)
        await session.commit()
        return revoked

    @staticmethod
    async def upsert_admin_user(
        session: AsyncSession,
        mobile_number: str,
        full_name: str,
    ) -> AdminUserRecord:
        stmt = text("SELECT * FROM sp_upsert_admin_user(:p_mobile_number, :p_full_name)")
        res = await session.execute(
            stmt,
            {"p_mobile_number": mobile_number, "p_full_name": full_name},
        )
        row = res.mappings().one()
        await session.commit()
        return AdminUserRecord(**dict(row))
