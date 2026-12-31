"""Pydantic schemas for REST API, Admin settings, and WebSocket payloads."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

InputType = Literal["image", "video", "camera", "handwritten"]


class BoundingBox(BaseModel):
    x1: int
    y1: int
    x2: int
    y2: int


class PlateDetectionItem(BaseModel):
    plate_number: str
    raw_ocr_text: str = ""
    confidence: float
    detector_confidence: float = 0.0
    ocr_confidence: float = 0.0
    bbox: BoundingBox
    guardrail_status: str
    is_flagged: bool
    is_duplicate: bool = False
    saved: bool = False
    plate_id: int | None = None
    image_url: str | None = None
    camera_source: str = "web"
    input_type: InputType = "image"
    detected_at: datetime | None = None


class DetectImageResponse(BaseModel):
    app_name: str
    count: int
    saved_count: int
    latency_ms: float
    frame_width: int
    frame_height: int
    detections: list[PlateDetectionItem]
    notes: list[str] = Field(default_factory=list)


class FrameRequest(BaseModel):
    frame: str = Field(..., description="Base64 encoded image or data URL")
    camera_source: str = Field(default="mobile-camera", max_length=100)
    input_type: InputType = "camera"
    save: bool = True


class VideoUploadResponse(BaseModel):
    job_id: str
    filename: str
    status: str
    frame_skip: int
    message: str


class VideoJobStatus(BaseModel):
    job_id: str
    filename: str
    status: str
    total_frames: int = 0
    processed_frames: int = 0
    detections_saved: int = 0
    unique_plates: list[str] = Field(default_factory=list)
    error: str | None = None


class DetectedPlateRecord(BaseModel):
    id: int
    plate_number: str
    confidence: float
    camera_source: str
    input_type: str
    is_flagged: bool
    guardrail_status: str
    detected_at: datetime
    image_url: str | None = None


class PlatesListResponse(BaseModel):
    items: list[DetectedPlateRecord]
    total_count: int
    limit: int
    offset: int


class DashboardStatsResponse(BaseModel):
    total_detections: int
    flagged_detections: int
    detections_today: int
    avg_confidence: float
    unique_plates: int
    breakdown_by_type: dict[str, int] = Field(default_factory=dict)


class ModelConfigSchema(BaseModel):
    id: int | None = None
    config_name: str = Field(default="default_indian_anpr_onnx", min_length=1, max_length=100)
    model_path: str = Field(..., min_length=1)
    base_model_path: str = Field(default="../ml_pipeline/weights/base_plate_detector.pt")
    ocr_engine: str = Field(default="easyocr", min_length=1, max_length=50)
    deployment_target: Literal["local", "cloud"] = "local"
    export_format: Literal["onnx", "gguf"] = "onnx"
    cloud_endpoint: str = ""
    local_llm_enabled: bool = False
    local_llm_model_name: str = Field(default="", max_length=100)
    local_llm_endpoint: str = Field(default="http://localhost:11434")
    is_active: bool = True
    updated_at: datetime | None = None


class ModelConfigUpdate(BaseModel):
    config_name: str = Field(default="default_indian_anpr_onnx", min_length=1, max_length=100)
    model_path: str = Field(..., min_length=1)
    base_model_path: str = Field(default="../ml_pipeline/weights/base_plate_detector.pt")
    ocr_engine: str = Field(default="easyocr", min_length=1, max_length=50)
    deployment_target: Literal["local", "cloud"] = "local"
    export_format: Literal["onnx", "gguf"] = "onnx"
    cloud_endpoint: str = ""
    local_llm_enabled: bool = False
    local_llm_model_name: str = Field(default="", max_length=100)
    local_llm_endpoint: str = Field(default="http://localhost:11434")


class HyperparametersSchema(BaseModel):
    id: int | None = None
    conf_threshold: float = Field(default=0.45, ge=0.05, le=0.99)
    iou_threshold: float = Field(default=0.45, ge=0.05, le=0.99)
    imgsz: int = Field(default=640, ge=160, le=1280)
    frame_skip: int = Field(default=5, ge=1, le=60)
    dedupe_window_sec: int = Field(default=10, ge=0, le=3600)
    ocr_min_confidence: float = Field(default=0.35, ge=0.01, le=0.99)
    max_detections: int = Field(default=5, ge=1, le=50)
    rotation_correction: bool = True
    updated_at: datetime | None = None


class HyperparametersUpdate(BaseModel):
    conf_threshold: float = Field(default=0.45, ge=0.05, le=0.99)
    iou_threshold: float = Field(default=0.45, ge=0.05, le=0.99)
    imgsz: int = Field(default=640, ge=160, le=1280)
    frame_skip: int = Field(default=5, ge=1, le=60)
    dedupe_window_sec: int = Field(default=10, ge=0, le=3600)
    ocr_min_confidence: float = Field(default=0.35, ge=0.01, le=0.99)
    max_detections: int = Field(default=5, ge=1, le=50)
    rotation_correction: bool = True


class GuardrailsSchema(BaseModel):
    id: int | None = None
    min_plate_length: int = Field(default=4, ge=1, le=20)
    max_plate_length: int = Field(default=13, ge=2, le=32)
    allowed_regex: str = Field(default="^[A-Z0-9]+$", min_length=1)
    indian_plate_strict_mode: bool = False
    block_duplicate_within_sec: int = Field(default=10, ge=0, le=3600)
    max_upload_size_mb: int = Field(default=50, ge=1, le=500)
    auto_flag_low_conf_below: float = Field(default=0.55, ge=0.0, le=1.0)
    rate_limit_per_min: int = Field(default=120, ge=5, le=5000)
    updated_at: datetime | None = None


class GuardrailsUpdate(BaseModel):
    min_plate_length: int = Field(default=4, ge=1, le=20)
    max_plate_length: int = Field(default=13, ge=2, le=32)
    allowed_regex: str = Field(default="^[A-Z0-9]+$", min_length=1)
    indian_plate_strict_mode: bool = False
    block_duplicate_within_sec: int = Field(default=10, ge=0, le=3600)
    max_upload_size_mb: int = Field(default=50, ge=1, le=500)
    auto_flag_low_conf_below: float = Field(default=0.55, ge=0.0, le=1.0)
    rate_limit_per_min: int = Field(default=120, ge=5, le=5000)


class AuditLogRecord(BaseModel):
    id: int
    action: str
    details: dict[str, Any]
    created_at: datetime


class AuditLogsResponse(BaseModel):
    items: list[AuditLogRecord]
    total_count: int


class HealthResponse(BaseModel):
    app_name: str
    status: str
    postgres_connected: bool
    onnx_model_loaded: bool
    onnx_model_path: str
    ocr_engine: str
    ws_worker_reachable: bool
    timestamp: datetime


class OtpRequestPayload(BaseModel):
    mobile_number: str = Field(..., min_length=8, max_length=20)


class OtpRequestResponse(BaseModel):
    sent: bool
    mobile_number: str
    expires_in_sec: int
    message: str
    dev_otp_hint: str | None = None


class OtpVerifyPayload(BaseModel):
    mobile_number: str = Field(..., min_length=8, max_length=20)
    otp_code: str = Field(..., min_length=6, max_length=6)


class AdminIdentity(BaseModel):
    admin_id: int
    mobile_number: str
    full_name: str
    expires_at: datetime


class AdminSessionResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    admin: AdminIdentity


class AdminUserCreatePayload(BaseModel):
    mobile_number: str = Field(..., min_length=8, max_length=20)
    full_name: str = Field(default="ANPR Admin", min_length=2, max_length=100)


class AdminUserRecord(BaseModel):
    id: int
    mobile_number: str
    full_name: str
    is_active: bool
    created_at: datetime


class MlBaseTrainRequest(BaseModel):
    epochs: int = Field(default=10, ge=1, le=300)
    batch: int = Field(default=8, ge=1, le=128)
    imgsz: int = Field(default=640, ge=160, le=1280)
    lr0: float = Field(default=0.01, gt=0.0, le=0.5)


class MlDomainFinetuneRequest(BaseModel):
    domain_preset: str = Field(default="indian_rto_angled")
    epochs: int = Field(default=10, ge=1, le=300)
    batch: int = Field(default=8, ge=1, le=128)
    imgsz: int = Field(default=640, ge=160, le=1280)
    lr0: float = Field(default=0.002, gt=0.0, le=0.5)
    freeze: int = Field(default=0, ge=0, le=20)
    degrees: float = Field(default=22.0, ge=0.0, le=45.0)
    mosaic: float = Field(default=0.85, ge=0.0, le=1.0)


class MlConvertRequest(BaseModel):
    format: Literal["onnx", "gguf"] = "onnx"
    imgsz: int = Field(default=640, ge=160, le=1280)
    simplify: bool = True
    quantization: str = Field(default="Q4_K_M")
    model_name: str = Field(default="anpr-local-ocr")
    deployment_target: Literal["local", "cloud"] = "local"
