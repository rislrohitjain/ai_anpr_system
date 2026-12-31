"""Optional ML Training & Dataset Management Service (Port 7005) for ai_anpr_system."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from download_and_prepare import download_and_prepare
from export_onnx import export_to_onnx
from finetune import finetune_model
from train_base import train_base_model

BASE_DIR = Path(__file__).resolve().parent
WEIGHTS_DIR = BASE_DIR / "weights"
DATASETS_DIR = BASE_DIR / "datasets"

app = FastAPI(title="ai_anpr_system ML Training & Dataset Service", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

_job_lock = asyncio.Lock()
_job_state: dict[str, Any] = {
    "status": "idle",
    "current_task": None,
    "started_at": None,
    "finished_at": None,
    "last_result": None,
    "last_error": None,
}


class TrainBaseRequest(BaseModel):
    epochs: int = Field(default=10, ge=1, le=300)
    batch: int = Field(default=8, ge=1, le=128)
    imgsz: int = Field(default=640, ge=160, le=1280)
    lr0: float = Field(default=0.01, gt=0.0, le=0.5)


class FinetuneRequest(BaseModel):
    epochs: int = Field(default=10, ge=1, le=300)
    batch: int = Field(default=8, ge=1, le=128)
    imgsz: int = Field(default=640, ge=160, le=1280)
    lr0: float = Field(default=0.002, gt=0.0, le=0.5)
    freeze: int = Field(default=0, ge=0, le=20)
    degrees: float = Field(default=22.0, ge=0.0, le=45.0)
    mosaic: float = Field(default=0.85, ge=0.0, le=1.0)


class ExportRequest(BaseModel):
    imgsz: int = Field(default=640, ge=160, le=1280)
    simplify: bool = True


async def _run_job(task_name: str, fn, *args, **kwargs) -> None:
    async with _job_lock:
        _job_state.update(
            {
                "status": "running",
                "current_task": task_name,
                "started_at": datetime.now(timezone.utc).isoformat(),
                "finished_at": None,
                "last_error": None,
            }
        )
        try:
            result = await asyncio.to_thread(fn, *args, **kwargs)
            _job_state["status"] = "completed"
            _job_state["last_result"] = str(result) if not isinstance(result, dict) else result
        except Exception as exc:
            _job_state["status"] = "failed"
            _job_state["last_error"] = str(exc)
        finally:
            _job_state["finished_at"] = datetime.now(timezone.utc).isoformat()


@app.get("/api/ml/health")
async def ml_health() -> dict[str, Any]:
    train_images = list((DATASETS_DIR / "train" / "images").glob("*")) if (DATASETS_DIR / "train" / "images").exists() else []
    val_images = list((DATASETS_DIR / "val" / "images").glob("*")) if (DATASETS_DIR / "val" / "images").exists() else []
    return {
        "service": "ml_training_service",
        "status": "ok",
        "job": _job_state,
        "dataset": {
            "train_images": len(train_images),
            "val_images": len(val_images),
            "train_yaml_exists": (DATASETS_DIR / "train.yaml").exists(),
        },
        "weights": {
            "base_pt": (WEIGHTS_DIR / "base_plate_detector.pt").exists(),
            "finetuned_pt": (WEIGHTS_DIR / "finetuned_plate_detector.pt").exists(),
            "onnx": (WEIGHTS_DIR / "plate_detector.onnx").exists(),
        },
    }


@app.post("/api/ml/prepare-dataset")
async def trigger_prepare_dataset() -> dict[str, Any]:
    if _job_lock.locked():
        raise HTTPException(status_code=409, detail="Another ML job is currently running.")
    asyncio.create_task(_run_job("prepare_dataset", download_and_prepare))
    return {"accepted": True, "task": "prepare_dataset"}


@app.post("/api/ml/train-base")
async def trigger_train_base(req: TrainBaseRequest) -> dict[str, Any]:
    if _job_lock.locked():
        raise HTTPException(status_code=409, detail="Another ML job is currently running.")
    asyncio.create_task(
        _run_job(
            "train_base",
            train_base_model,
            epochs=req.epochs,
            batch=req.batch,
            imgsz=req.imgsz,
            lr0=req.lr0,
        )
    )
    return {"accepted": True, "task": "train_base"}


@app.post("/api/ml/finetune")
async def trigger_finetune(req: FinetuneRequest) -> dict[str, Any]:
    if _job_lock.locked():
        raise HTTPException(status_code=409, detail="Another ML job is currently running.")
    asyncio.create_task(
        _run_job(
            "finetune",
            finetune_model,
            overrides=req.model_dump(),
        )
    )
    return {"accepted": True, "task": "finetune"}


@app.post("/api/ml/export-onnx")
async def trigger_export_onnx(req: ExportRequest) -> dict[str, Any]:
    if _job_lock.locked():
        raise HTTPException(status_code=409, detail="Another ML job is currently running.")
    asyncio.create_task(
        _run_job(
            "export_onnx",
            export_to_onnx,
            imgsz=req.imgsz,
            simplify=req.simplify,
        )
    )
    return {"accepted": True, "task": "export_onnx"}
