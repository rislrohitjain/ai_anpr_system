"""Main Async FastAPI Backend (Port 7002) for ai_anpr_system."""

from __future__ import annotations

import asyncio
import json
import tempfile
import uuid
import zipfile
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

import aiofiles
import cv2
import httpx
import numpy as np
import yaml
from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from app.auth import (
    bearer_scheme,
    generate_otp_code,
    generate_session_token,
    hash_otp,
    normalize_mobile_number,
    require_admin_auth,
)
from app.config import MONOREPO_ROOT, get_settings
from app.database import check_db_connection, get_db_session
from app.guardrails import GuardrailService
from app.inference import (
    _run_onnx_sync,
    decode_base64_image,
    decode_image_bytes,
    infer_and_persist_frame,
    process_video_background,
)
from app.model_manager import model_manager
from app.schemas import (
    AdminIdentity,
    AdminSessionResponse,
    AdminUserCreatePayload,
    AdminUserRecord,
    AuditLogsResponse,
    DashboardStatsResponse,
    DetectImageResponse,
    FrameRequest,
    GuardrailsSchema,
    GuardrailsUpdate,
    HealthResponse,
    HyperparametersSchema,
    HyperparametersUpdate,
    InputType,
    MlBaseTrainRequest,
    MlConvertRequest,
    MlDomainFinetuneRequest,
    ModelConfigSchema,
    ModelConfigUpdate,
    OtpRequestPayload,
    OtpRequestResponse,
    OtpVerifyPayload,
    PlatesListResponse,
    VideoJobStatus,
    VideoUploadResponse,
)
from app.sp_repository import StoredProcedureRepository

settings = get_settings()
guardrail_service = GuardrailService()
video_jobs: dict[str, dict[str, Any]] = {}

ML_DIR = MONOREPO_ROOT / "ml_pipeline"
ML_PYTHON = ML_DIR / ".venv" / "Scripts" / "python.exe"
_ml_lock = asyncio.Lock()
_ml_job: dict[str, Any] = {
    "status": "idle",
    "current_task": None,
    "started_at": None,
    "finished_at": None,
    "last_output": "",
    "last_error": None,
}


@asynccontextmanager
async def lifespan(_: FastAPI):
    await model_manager.initialize()
    yield


app = FastAPI(
    title=f"{settings.APP_NAME} API",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],
)


@app.middleware("http")
async def add_private_network_access_header(request: Request, call_next):
    response = await call_next(request)
    response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response


def _client_key(request: Request) -> str:
    return request.client.host if request.client else "anonymous"


@app.post("/api/auth/request-otp", response_model=OtpRequestResponse)
async def request_admin_otp(
    request: Request,
    payload: OtpRequestPayload,
    session: AsyncSession = Depends(get_db_session),
) -> OtpRequestResponse:
    guardrail_service.enforce_rate_limit(_client_key(request), model_manager.guardrails)
    mobile = normalize_mobile_number(payload.mobile_number)

    admin = await StoredProcedureRepository.get_admin_by_mobile(session, mobile)
    if admin is None:
        raise HTTPException(
            status_code=404,
            detail="This mobile number is not registered as an active Admin.",
        )

    otp_code = generate_otp_code()
    otp_digest = hash_otp(mobile, otp_code)
    await StoredProcedureRepository.create_admin_otp(
        session=session,
        mobile_number=mobile,
        otp_hash=otp_digest,
        ttl_sec=settings.OTP_TTL_SEC,
    )
    print(f"[AUTH][OTP] Admin mobile={mobile} otp={otp_code} (ttl={settings.OTP_TTL_SEC}s)")

    return OtpRequestResponse(
        sent=True,
        mobile_number=mobile,
        expires_in_sec=settings.OTP_TTL_SEC,
        message="6-digit OTP generated for admin verification.",
        dev_otp_hint=otp_code if settings.OTP_DEV_PREVIEW else None,
    )


@app.post("/api/auth/verify-otp", response_model=AdminSessionResponse)
async def verify_admin_otp(
    request: Request,
    payload: OtpVerifyPayload,
    session: AsyncSession = Depends(get_db_session),
) -> AdminSessionResponse:
    guardrail_service.enforce_rate_limit(_client_key(request), model_manager.guardrails)
    mobile = normalize_mobile_number(payload.mobile_number)
    otp_digest = hash_otp(mobile, payload.otp_code)
    token = generate_session_token()

    res = await StoredProcedureRepository.verify_admin_otp(
        session=session,
        mobile_number=mobile,
        otp_hash=otp_digest,
        session_token=token,
        session_ttl_hours=settings.SESSION_TTL_HOURS,
    )
    if not res["success"]:
        raise HTTPException(status_code=401, detail=res["message"])

    return AdminSessionResponse(
        access_token=res["session_token"],
        admin=AdminIdentity(
            admin_id=res["admin_id"],
            mobile_number=res["mobile_number"],
            full_name=res["full_name"],
            expires_at=res["expires_at"],
        ),
    )


@app.get("/api/auth/me", response_model=AdminIdentity)
async def get_current_admin(
    admin: AdminIdentity = Depends(require_admin_auth),
) -> AdminIdentity:
    return admin


@app.post("/api/auth/logout")
async def logout_admin(
    credentials=Depends(bearer_scheme),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, bool]:
    if credentials and credentials.credentials:
        await StoredProcedureRepository.revoke_admin_session(session, credentials.credentials)
    return {"logged_out": True}


@app.get("/api/health", response_model=HealthResponse)
async def health_check() -> HealthResponse:
    db_ok = await check_db_connection()
    if db_ok:
        await model_manager.ensure_fresh_config(ttl_sec=1.0)

    ws_ok = False
    for scheme in ("https", "http"):
        try:
            async with httpx.AsyncClient(timeout=1.5, verify=False) as client:
                resp = await client.get(
                    f"{scheme}://{settings.resolved_server_host}:{settings.WS_PORT}/ws/health"
                )
                if resp.status_code == 200:
                    ws_ok = True
                    break
        except Exception:
            continue

    overall = "healthy" if (db_ok and model_manager.ort_session is not None) else "degraded"
    return HealthResponse(
        app_name=settings.APP_NAME,
        status=overall,
        postgres_connected=db_ok,
        onnx_model_loaded=model_manager.ort_session is not None,
        onnx_model_path=model_manager.resolved_model_path,
        ocr_engine=model_manager.model_config.ocr_engine,
        ws_worker_reachable=ws_ok,
        timestamp=datetime.now(timezone.utc),
    )


@app.post("/api/detect-image", response_model=DetectImageResponse)
async def detect_image(
    request: Request,
    file: UploadFile = File(...),
    camera_source: str = Form(default="upload-photo"),
    input_type: InputType = Form(default="image"),
) -> DetectImageResponse:
    await model_manager.ensure_fresh_config()
    guardrail_service.enforce_rate_limit(_client_key(request), model_manager.guardrails)

    data = await file.read()
    guardrail_service.validate_upload(
        content_type=file.content_type,
        size_bytes=len(data),
        rules=model_manager.guardrails,
        kind="image",
    )

    try:
        img = await asyncio.to_thread(decode_image_bytes, data)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        result = await infer_and_persist_frame(
            img=img,
            manager=model_manager,
            guardrails_svc=guardrail_service,
            camera_source=camera_source,
            input_type=input_type,
            save_to_db=True,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    return DetectImageResponse(app_name=settings.APP_NAME, **result)


@app.post("/api/upload-video", response_model=VideoUploadResponse)
async def upload_video(
    request: Request,
    file: UploadFile = File(...),
    camera_source: str = Form(default="video-upload"),
) -> VideoUploadResponse:
    await model_manager.ensure_fresh_config()
    guardrail_service.enforce_rate_limit(_client_key(request), model_manager.guardrails)

    data = await file.read()
    guardrail_service.validate_upload(
        content_type=file.content_type,
        size_bytes=len(data),
        rules=model_manager.guardrails,
        kind="video",
    )

    job_id = str(uuid.uuid4())
    suffix = Path(file.filename or "upload.mp4").suffix or ".mp4"
    target_path = settings.upload_path / f"{job_id}{suffix}"

    async with aiofiles.open(target_path, "wb") as out:
        await out.write(data)

    job_state: dict[str, Any] = {
        "job_id": job_id,
        "filename": file.filename or target_path.name,
        "status": "processing",
        "total_frames": 0,
        "processed_frames": 0,
        "detections_saved": 0,
        "unique_plates": [],
        "error": None,
    }
    video_jobs[job_id] = job_state

    asyncio.create_task(
        process_video_background(
            video_path=target_path,
            job_state=job_state,
            manager=model_manager,
            guardrails_svc=guardrail_service,
            camera_source=camera_source,
        )
    )

    return VideoUploadResponse(
        job_id=job_id,
        filename=job_state["filename"],
        status="processing",
        frame_skip=model_manager.hyperparameters.frame_skip,
        message="Video accepted for asynchronous background processing.",
    )


@app.get("/api/video-jobs/{job_id}", response_model=VideoJobStatus)
async def get_video_job_status(job_id: str) -> VideoJobStatus:
    job = video_jobs.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Video job not found.")
    return VideoJobStatus(**job)


@app.post("/api/process-frame", response_model=DetectImageResponse)
async def process_frame(request: Request) -> DetectImageResponse:
    """Accept either JSON {frame: base64} or multipart form-data image for camera frame fallback."""
    await model_manager.ensure_fresh_config()
    guardrail_service.enforce_rate_limit(_client_key(request), model_manager.guardrails)

    content_type = (request.headers.get("content-type") or "").lower()
    save_to_db = True
    camera_source = "mobile-camera"
    input_type: InputType = "camera"

    if "multipart/form-data" in content_type:
        form = await request.form()
        upload = form.get("file") or form.get("frame")
        if upload is None or not hasattr(upload, "read"):
            raise HTTPException(status_code=400, detail="Missing multipart image file.")
        raw_bytes = await upload.read()
        guardrail_service.validate_upload(
            getattr(upload, "content_type", "image/jpeg"),
            len(raw_bytes),
            model_manager.guardrails,
            kind="image",
        )
        camera_source = str(form.get("camera_source") or "mobile-camera")
        raw_type = str(form.get("input_type") or "camera")
        input_type = raw_type if raw_type in ("image", "video", "camera", "handwritten") else "camera"
        save_to_db = str(form.get("save", "true")).lower() != "false"
        img = await asyncio.to_thread(decode_image_bytes, raw_bytes)
    else:
        body = await request.json()
        payload = FrameRequest(**body)
        camera_source = payload.camera_source
        input_type = payload.input_type
        save_to_db = payload.save
        try:
            img = await asyncio.to_thread(decode_base64_image, payload.frame)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid base64 frame: {exc}") from exc

    try:
        result = await infer_and_persist_frame(
            img=img,
            manager=model_manager,
            guardrails_svc=guardrail_service,
            camera_source=camera_source,
            input_type=input_type,
            save_to_db=save_to_db,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    return DetectImageResponse(app_name=settings.APP_NAME, **result)


def _plate_snapshot_path(plate_id: int) -> Path:
    return settings.upload_path / "plate_snapshots" / f"plate_{plate_id}.jpg"


@app.get("/api/plates", response_model=PlatesListResponse)
async def list_plates(
    search: str | None = Query(default=None),
    input_type: str | None = Query(default=None),
    guardrail_status: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    session: AsyncSession = Depends(get_db_session),
) -> PlatesListResponse:
    items, total = await StoredProcedureRepository.get_plates(
        session=session,
        search=search,
        input_type=input_type,
        limit=limit,
        offset=offset,
        guardrail_status=guardrail_status,
    )
    for item in items:
        if _plate_snapshot_path(item.id).exists():
            item.image_url = f"/api/plates/{item.id}/image"
    return PlatesListResponse(items=items, total_count=total, limit=limit, offset=offset)


@app.get("/api/plates/{plate_id}/image")
async def get_plate_image(plate_id: int) -> FileResponse:
    snap = _plate_snapshot_path(plate_id)
    if not snap.exists():
        raise HTTPException(
            status_code=404,
            detail=f"Snapshot image not found for Plate ID {plate_id}.",
        )
    return FileResponse(
        path=str(snap),
        media_type="image/jpeg",
        filename=f"plate_{plate_id}.jpg",
    )


@app.delete("/api/plates/{plate_id}")
async def delete_plate(
    plate_id: int,
    _admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    deleted = await StoredProcedureRepository.delete_plate(session, plate_id)
    if not deleted:
        raise HTTPException(status_code=404, detail=f"Plate ID {plate_id} not found.")
    _plate_snapshot_path(plate_id).unlink(missing_ok=True)
    return {"deleted": True, "plate_id": plate_id}


@app.get("/api/dashboard/stats", response_model=DashboardStatsResponse)
async def dashboard_stats(
    session: AsyncSession = Depends(get_db_session),
) -> DashboardStatsResponse:
    return await StoredProcedureRepository.get_dashboard_stats(session)


@app.post("/api/admin/users", response_model=AdminUserRecord)
async def add_or_update_admin_user(
    payload: AdminUserCreatePayload,
    _admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> AdminUserRecord:
    mobile = normalize_mobile_number(payload.mobile_number)
    return await StoredProcedureRepository.upsert_admin_user(session, mobile, payload.full_name)


@app.get("/api/admin/model-config", response_model=ModelConfigSchema)
async def get_model_config(
    _admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> ModelConfigSchema:
    cfg = await StoredProcedureRepository.get_active_model_config(session)
    if cfg is None:
        raise HTTPException(status_code=404, detail="No active model config found.")
    return cfg


@app.put("/api/admin/model-config", response_model=ModelConfigSchema)
async def update_model_config(
    payload: ModelConfigUpdate,
    _admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> ModelConfigSchema:
    updated = await StoredProcedureRepository.update_model_config(session, payload)
    await model_manager.reload_from_db(force_reload_weights=True)
    return updated


@app.get("/api/admin/hyperparameters", response_model=HyperparametersSchema)
async def get_hyperparameters(
    _admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> HyperparametersSchema:
    hp = await StoredProcedureRepository.get_hyperparameters(session)
    if hp is None:
        raise HTTPException(status_code=404, detail="Hyperparameters not initialized.")
    return hp


@app.put("/api/admin/hyperparameters", response_model=HyperparametersSchema)
async def update_hyperparameters(
    payload: HyperparametersUpdate,
    _admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> HyperparametersSchema:
    updated = await StoredProcedureRepository.update_hyperparameters(session, payload)
    await model_manager.reload_from_db(force_reload_weights=False)
    return updated


@app.get("/api/admin/guardrails", response_model=GuardrailsSchema)
async def get_guardrails(
    _admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> GuardrailsSchema:
    rules = await StoredProcedureRepository.get_guardrails(session)
    if rules is None:
        raise HTTPException(status_code=404, detail="Guardrails not initialized.")
    return rules


@app.put("/api/admin/guardrails", response_model=GuardrailsSchema)
async def update_guardrails(
    payload: GuardrailsUpdate,
    _admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> GuardrailsSchema:
    updated = await StoredProcedureRepository.update_guardrails(session, payload)
    await model_manager.reload_from_db(force_reload_weights=False)
    return updated


@app.get("/api/admin/audit-logs", response_model=AuditLogsResponse)
async def get_audit_logs(
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    _admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> AuditLogsResponse:
    items, total = await StoredProcedureRepository.get_audit_logs(
        session=session, limit=limit, offset=offset
    )
    return AuditLogsResponse(items=items, total_count=total)


@app.post("/api/admin/reload")
async def trigger_hot_reload(
    _admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    status_info = await model_manager.reload_from_db(force_reload_weights=True)
    await StoredProcedureRepository.log_audit(session, "MANUAL_HOT_RELOAD", status_info)
    return {"reloaded": True, **status_info}


async def _run_ml_subprocess(task_name: str, args: list[str]) -> None:
    python_exe = str(ML_PYTHON if ML_PYTHON.exists() else "python")
    async with _ml_lock:
        _ml_job.update(
            {
                "status": "running",
                "current_task": task_name,
                "started_at": datetime.now(timezone.utc).isoformat(),
                "finished_at": None,
                "last_error": None,
            }
        )
        try:
            proc = await asyncio.create_subprocess_exec(
                python_exe,
                *args,
                cwd=str(ML_DIR),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )
            stdout_bytes, _ = await proc.communicate()
            output = (stdout_bytes or b"").decode("utf-8", errors="replace")[-3000:]
            _ml_job["last_output"] = output
            if proc.returncode != 0:
                _ml_job["status"] = "failed"
                _ml_job["last_error"] = f"Exited with code {proc.returncode}"
            else:
                _ml_job["status"] = "completed"
        except Exception as exc:
            _ml_job["status"] = "failed"
            _ml_job["last_error"] = str(exc)
        finally:
            _ml_job["finished_at"] = datetime.now(timezone.utc).isoformat()


@app.get("/api/admin/ml/status")
async def get_ml_studio_status(
    _admin: AdminIdentity = Depends(require_admin_auth),
) -> dict[str, Any]:
    datasets_dir = ML_DIR / "datasets"
    weights_dir = ML_DIR / "weights"
    train_imgs = list((datasets_dir / "train" / "images").glob("*")) if (datasets_dir / "train" / "images").exists() else []
    val_imgs = list((datasets_dir / "val" / "images").glob("*")) if (datasets_dir / "val" / "images").exists() else []
    gguf_paths = sorted(weights_dir.glob("*.gguf")) if weights_dir.exists() else []
    gguf_files = [p.name for p in gguf_paths]
    onnx_paths = sorted(weights_dir.glob("*.onnx")) if weights_dir.exists() else []
    onnx_files = [p.name for p in onnx_paths]

    base_pt = weights_dir / "base_plate_detector.pt"
    ft_pt = weights_dir / "finetuned_plate_detector.pt"
    main_onnx = weights_dir / "plate_detector.onnx"
    modelfile_path = weights_dir / "Modelfile.anpr"
    gguf_manifest_path = weights_dir / "gguf_manifest.json"

    gguf_size_bytes = sum(p.stat().st_size for p in gguf_paths)
    for extra in (modelfile_path, gguf_manifest_path):
        if extra.exists():
            gguf_size_bytes += extra.stat().st_size

    domain_root = datasets_dir / "domain_samples"
    domain_counts: dict[str, int] = {}
    if domain_root.exists():
        for d in sorted(domain_root.iterdir()):
            if d.is_dir():
                domain_counts[d.name] = len(list(d.glob("*.jpg"))) + len(list(d.glob("*.png")))

    return {
        "job": _ml_job,
        "dataset": {
            "train_images": len(train_imgs),
            "val_images": len(val_imgs),
            "train_yaml_exists": (datasets_dir / "train.yaml").exists(),
            "domain_samples": domain_counts,
        },
        "models": {
            "base_model": {
                "name": "YOLOv8n Base Plate Detector (From Scratch)",
                "path": "../ml_pipeline/weights/base_plate_detector.pt",
                "exists": base_pt.exists(),
                "size_bytes": base_pt.stat().st_size if base_pt.exists() else 0,
            },
            "custom_domain_model": {
                "name": "Domain Fine-Tuned Indian & Handwritten Plate Detector",
                "path": "../ml_pipeline/weights/finetuned_plate_detector.pt",
                "exists": ft_pt.exists(),
                "size_bytes": ft_pt.stat().st_size if ft_pt.exists() else 0,
            },
            "onnx_artifact": {
                "name": "Simplified ONNX Runtime Detector",
                "path": "../ml_pipeline/weights/plate_detector.onnx",
                "exists": main_onnx.exists() or len(onnx_paths) > 0,
                "size_bytes": sum(p.stat().st_size for p in onnx_paths),
            },
            "onnx_artifacts": onnx_files,
            "gguf_artifacts": gguf_files,
            "gguf_size_bytes": gguf_size_bytes,
            "modelfile_exists": modelfile_path.exists(),
        },
    }


ModelDownloadType = Literal["base", "finetuned", "onnx", "gguf", "all"]

_DOWNLOAD_FILENAMES: dict[ModelDownloadType, str] = {
    "base": "anpr-base-model.zip",
    "finetuned": "anpr-finetuned-model.zip",
    "onnx": "anpr-onnx-model.zip",
    "gguf": "anpr-gguf-model.zip",
    "all": "anpr-all-models.zip",
}


def _collect_single_model_entries(kind: Literal["base", "finetuned", "onnx", "gguf"]) -> list[tuple[Path, str]]:
    """Collect existing model weights and companion metadata files for a given artifact type."""
    weights_dir = ML_DIR / "weights"
    runs_dir = ML_DIR / "runs"
    entries: list[tuple[Path, str]] = []

    if kind in ("base", "finetuned"):
        weight_name = "base_plate_detector.pt" if kind == "base" else "finetuned_plate_detector.pt"
        run_name = "base_plate_detector" if kind == "base" else "finetuned_plate_detector"
        arc_folder = "base_model" if kind == "base" else "finetuned_model"
        weight_path = weights_dir / weight_name
        if not weight_path.exists():
            return []
        entries.append((weight_path, f"{arc_folder}/{weight_name}"))
        for meta_name, arc_name in (("args.yaml", "training_args.yaml"), ("results.csv", "training_results.csv")):
            meta_path = runs_dir / run_name / meta_name
            if meta_path.exists():
                entries.append((meta_path, f"{arc_folder}/{arc_name}"))
        return entries

    if kind == "onnx":
        onnx_files = sorted(weights_dir.glob("*.onnx")) if weights_dir.exists() else []
        return [(p, f"onnx/{p.name}") for p in onnx_files]

    gguf_files = sorted(weights_dir.glob("*.gguf")) if weights_dir.exists() else []
    if not gguf_files:
        return []
    entries.extend((p, f"gguf/{p.name}") for p in gguf_files)
    for companion in ("Modelfile.anpr", "gguf_manifest.json"):
        companion_path = weights_dir / companion
        if companion_path.exists():
            entries.append((companion_path, f"gguf/{companion}"))
    return entries


def _build_model_zip_sync(model_type: ModelDownloadType) -> tuple[Path, str, dict[str, Any]]:
    """Package requested model artifact(s) into a temporary ZIP file."""
    targets: tuple[Literal["base", "finetuned", "onnx", "gguf"], ...] = (
        ("base", "finetuned", "onnx", "gguf") if model_type == "all" else (model_type,)
    )
    entries: list[tuple[Path, str]] = []
    for target in targets:
        entries.extend(_collect_single_model_entries(target))

    if not entries:
        label = "any trained/exported model" if model_type == "all" else f"'{model_type}' model"
        raise FileNotFoundError(f"No artifacts found for {label}. Train or export it first.")

    manifest: dict[str, Any] = {
        "model_type": model_type,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "files": [
            {"archive_path": arcname, "size_bytes": src.stat().st_size}
            for src, arcname in entries
        ],
    }

    tmp_file = tempfile.NamedTemporaryFile(
        prefix=f"anpr_{model_type}_",
        suffix=".zip",
        delete=False,
    )
    tmp_path = Path(tmp_file.name)
    tmp_file.close()

    try:
        with zipfile.ZipFile(tmp_path, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
            for src, arcname in entries:
                zf.write(src, arcname=arcname)
            zf.writestr("manifest.json", json.dumps(manifest, indent=2))
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    return tmp_path, _DOWNLOAD_FILENAMES[model_type], manifest


def _cleanup_temp_file(path: Path) -> None:
    path.unlink(missing_ok=True)


@app.get("/api/admin/ml/download/{model_type}")
async def admin_download_model_zip(
    model_type: ModelDownloadType,
    admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> FileResponse:
    try:
        tmp_path, filename, manifest = await asyncio.to_thread(_build_model_zip_sync, model_type)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    await StoredProcedureRepository.log_audit(
        session,
        "ML_MODEL_DOWNLOADED",
        {
            "admin": admin.mobile_number,
            "model_type": model_type,
            "filename": filename,
            "file_count": len(manifest["files"]),
            "zip_size_bytes": tmp_path.stat().st_size,
        },
    )

    return FileResponse(
        path=str(tmp_path),
        media_type="application/zip",
        filename=filename,
        background=BackgroundTask(_cleanup_temp_file, tmp_path),
    )


@app.post("/api/admin/ml/prepare-dataset")
async def admin_prepare_dataset(
    admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    if _ml_lock.locked():
        raise HTTPException(status_code=409, detail="Another ML job is currently running.")
    await StoredProcedureRepository.log_audit(
        session, "ML_PREPARE_DATASET", {"admin": admin.mobile_number}
    )
    asyncio.create_task(_run_ml_subprocess("prepare_dataset", ["download_and_prepare.py"]))
    return {"accepted": True, "task": "prepare_dataset"}


@app.post("/api/admin/ml/train-base")
async def admin_train_base(
    req: MlBaseTrainRequest,
    admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    if _ml_lock.locked():
        raise HTTPException(status_code=409, detail="Another ML job is currently running.")
    await StoredProcedureRepository.log_audit(
        session, "ML_TRAIN_BASE", {"admin": admin.mobile_number, **req.model_dump()}
    )
    asyncio.create_task(
        _run_ml_subprocess(
            "train_base",
            [
                "train_base.py",
                "--epochs",
                str(req.epochs),
                "--batch",
                str(req.batch),
                "--imgsz",
                str(req.imgsz),
                "--lr0",
                str(req.lr0),
            ],
        )
    )
    return {"accepted": True, "task": "train_base"}


@app.post("/api/admin/ml/finetune-domain")
async def admin_finetune_domain(
    req: MlDomainFinetuneRequest,
    admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    if _ml_lock.locked():
        raise HTTPException(status_code=409, detail="Another ML job is currently running.")
    await StoredProcedureRepository.log_audit(
        session, "ML_DOMAIN_FINETUNE", {"admin": admin.mobile_number, **req.model_dump()}
    )
    asyncio.create_task(
        _run_ml_subprocess(
            f"finetune_domain:{req.domain_preset}",
            [
                "finetune.py",
                "--epochs",
                str(req.epochs),
                "--batch",
                str(req.batch),
                "--imgsz",
                str(req.imgsz),
                "--lr0",
                str(req.lr0),
                "--freeze",
                str(req.freeze),
                "--degrees",
                str(req.degrees),
                "--mosaic",
                str(req.mosaic),
            ],
        )
    )
    return {"accepted": True, "task": f"finetune_domain:{req.domain_preset}"}


@app.post("/api/admin/ml/convert")
async def admin_convert_model(
    req: MlConvertRequest,
    admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    if _ml_lock.locked():
        raise HTTPException(status_code=409, detail="Another ML job is currently running.")
    await StoredProcedureRepository.log_audit(
        session, "ML_CONVERT_MODEL", {"admin": admin.mobile_number, **req.model_dump()}
    )
    if req.format == "onnx":
        args = ["export_onnx.py", "--imgsz", str(req.imgsz)]
        if not req.simplify:
            args.append("--no-simplify")
        task_name = f"convert_onnx_{req.deployment_target}"
    else:
        args = [
            "export_gguf.py",
            "--quant",
            req.quantization,
            "--model-name",
            req.model_name,
            "--target",
            req.deployment_target,
        ]
        task_name = f"convert_gguf_{req.quantization}_{req.deployment_target}"

    asyncio.create_task(_run_ml_subprocess(task_name, args))
    return {"accepted": True, "task": task_name}


def _ensure_train_yaml(datasets_dir: Path) -> None:
    for split in ("train", "val"):
        (datasets_dir / split / "images").mkdir(parents=True, exist_ok=True)
        (datasets_dir / split / "labels").mkdir(parents=True, exist_ok=True)

    train_yaml = datasets_dir / "train.yaml"
    if not train_yaml.exists():
        payload = {
            "path": str(datasets_dir.resolve()),
            "train": "train/images",
            "val": "val/images",
            "nc": 1,
            "names": ["license_plate"],
        }
        train_yaml.write_text(yaml.safe_dump(payload, sort_keys=False), encoding="utf-8")


def _auto_label_frame_sync(
    img: np.ndarray,
    preset: str,
    input_mode: str,
    plate_hint: str,
    split: str = "train",
) -> dict[str, Any]:
    datasets_dir = ML_DIR / "datasets"
    _ensure_train_yaml(datasets_dir)

    h, w = img.shape[:2]
    yolo_lines: list[str] = []
    auto_detected = False

    if model_manager.ort_session is not None:
        try:
            dets = _run_onnx_sync(img, model_manager)
            for det in dets:
                bx = det["bbox"]
                bw = max(2.0, float(bx["x2"] - bx["x1"]))
                bh = max(2.0, float(bx["y2"] - bx["y1"]))
                cx = (float(bx["x1"]) + bw / 2.0) / max(1, w)
                cy = (float(bx["y1"]) + bh / 2.0) / max(1, h)
                yolo_lines.append(
                    f"0 {min(1.0, max(0.0, cx)):.6f} {min(1.0, max(0.0, cy)):.6f} "
                    f"{min(1.0, max(0.01, bw / max(1, w))):.6f} {min(1.0, max(0.01, bh / max(1, h))):.6f}"
                )
            if yolo_lines:
                auto_detected = True
        except Exception:
            yolo_lines = []

    if not yolo_lines:
        # Fallback bounding box for close-up camera/handwritten/society gate captures
        yolo_lines.append("0 0.500000 0.500000 0.780000 0.420000")

    safe_preset = "".join(ch if ch.isalnum() or ch in "_-" else "_" for ch in preset) or "society_parking"
    stem = f"dom_{safe_preset}_{input_mode}_{uuid.uuid4().hex[:10]}"

    img_out = datasets_dir / split / "images" / f"{stem}.jpg"
    lbl_out = datasets_dir / split / "labels" / f"{stem}.txt"
    cv2.imwrite(str(img_out), img)
    lbl_out.write_text("\n".join(yolo_lines) + "\n", encoding="utf-8")

    domain_dir = datasets_dir / "domain_samples" / safe_preset
    domain_dir.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(domain_dir / f"{stem}.jpg"), img)
    (domain_dir / f"{stem}.json").write_text(
        json.dumps(
            {
                "preset": safe_preset,
                "input_mode": input_mode,
                "plate_hint": plate_hint,
                "split": split,
                "auto_detected_bbox": auto_detected,
                "boxes_count": len(yolo_lines),
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
        ),
        encoding="utf-8",
    )

    return {
        "filename": img_out.name,
        "split": split,
        "auto_detected_bbox": auto_detected,
        "boxes_count": len(yolo_lines),
    }


def _extract_video_samples_sync(
    video_path: Path,
    preset: str,
    frame_step: int,
    max_frames: int,
) -> dict[str, Any]:
    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        raise RuntimeError(f"Could not open training video {video_path.name}")

    saved_items: list[dict[str, Any]] = []
    idx = 0
    try:
        while len(saved_items) < max_frames:
            ret, frame = cap.read()
            if not ret:
                break
            if idx % max(1, frame_step) == 0:
                split = "val" if (len(saved_items) % 5 == 4) else "train"
                saved_items.append(
                    _auto_label_frame_sync(
                        img=frame,
                        preset=preset,
                        input_mode="video",
                        plate_hint="",
                        split=split,
                    )
                )
            idx += 1
    finally:
        cap.release()
        try:
            video_path.unlink(missing_ok=True)
        except Exception:
            pass

    return {
        "frames_extracted": len(saved_items),
        "samples": saved_items,
    }


@app.post("/api/admin/ml/domain-samples/image")
async def upload_domain_image_sample(
    file: UploadFile = File(...),
    domain_preset: str = Form(default="society_parking"),
    input_mode: str = Form(default="photo"),
    plate_hint: str = Form(default=""),
    split: str = Form(default="train"),
    admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    data = await file.read()
    guardrail_service.validate_upload(
        content_type=file.content_type,
        size_bytes=len(data),
        rules=model_manager.guardrails,
        kind="image",
    )
    try:
        img = await asyncio.to_thread(decode_image_bytes, data)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    chosen_split = "val" if split == "val" else "train"
    mode = input_mode if input_mode in {"camera", "photo", "handwritten"} else "photo"
    saved = await asyncio.to_thread(
        _auto_label_frame_sync,
        img,
        domain_preset,
        mode,
        plate_hint.strip().upper(),
        chosen_split,
    )
    await StoredProcedureRepository.log_audit(
        session,
        "ML_DOMAIN_SAMPLE_ADDED",
        {"admin": admin.mobile_number, "preset": domain_preset, "mode": mode, **saved},
    )
    return {"added": 1, "preset": domain_preset, **saved}


@app.post("/api/admin/ml/domain-samples/video")
async def upload_domain_video_sample(
    file: UploadFile = File(...),
    domain_preset: str = Form(default="society_parking"),
    frame_step: int = Form(default=15),
    max_frames: int = Form(default=20),
    admin: AdminIdentity = Depends(require_admin_auth),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    data = await file.read()
    guardrail_service.validate_upload(
        content_type=file.content_type,
        size_bytes=len(data),
        rules=model_manager.guardrails,
        kind="video",
    )
    suffix = Path(file.filename or "domain.mp4").suffix or ".mp4"
    tmp_path = settings.upload_path / f"domain_{uuid.uuid4().hex}{suffix}"
    async with aiofiles.open(tmp_path, "wb") as f:
        await f.write(data)

    result = await asyncio.to_thread(
        _extract_video_samples_sync,
        tmp_path,
        domain_preset,
        max(1, min(frame_step, 120)),
        max(1, min(max_frames, 60)),
    )
    await StoredProcedureRepository.log_audit(
        session,
        "ML_DOMAIN_VIDEO_SAMPLES_ADDED",
        {
            "admin": admin.mobile_number,
            "preset": domain_preset,
            "frames_extracted": result["frames_extracted"],
        },
    )
    return {"preset": domain_preset, **result}
