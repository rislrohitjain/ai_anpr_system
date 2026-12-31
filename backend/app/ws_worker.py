"""Dedicated Async WebSocket Live Camera/Video Inference Worker (Port 7004)."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Any

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

from app.config import get_settings
from app.guardrails import GuardrailService
from app.inference import decode_base64_image, decode_image_bytes, infer_and_persist_frame
from app.model_manager import model_manager

settings = get_settings()
guardrail_service = GuardrailService()


@asynccontextmanager
async def lifespan(_: FastAPI):
    await model_manager.initialize()
    yield


app = FastAPI(
    title=f"{settings.APP_NAME} WebSocket Inference Worker",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def add_private_network_access_header(request: Request, call_next):
    response = await call_next(request)
    response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response


@app.get("/ws/health")
async def ws_health() -> dict[str, Any]:
    await model_manager.ensure_fresh_config(ttl_sec=2.0)
    return {
        "service": "ws_worker",
        "status": "ok" if model_manager.ort_session is not None else "degraded",
        "onnx_model_loaded": model_manager.ort_session is not None,
        "onnx_model_path": model_manager.resolved_model_path,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@app.websocket("/ws/live-scan")
async def ws_live_scan(websocket: WebSocket) -> None:
    await websocket.accept()
    client_host = websocket.client.host if websocket.client else "ws-client"

    try:
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                break

            await model_manager.ensure_fresh_config(ttl_sec=3.0)

            camera_source = "mobile-live-ws"
            save_to_db = True

            try:
                guardrail_service.enforce_rate_limit(client_host, model_manager.guardrails)

                if message.get("bytes") is not None:
                    img = await asyncio.to_thread(decode_image_bytes, message["bytes"])
                elif message.get("text") is not None:
                    raw_text = message["text"].strip()
                    if raw_text.startswith("{"):
                        payload = json.loads(raw_text)
                        if payload.get("type") == "ping":
                            await websocket.send_json({"type": "pong"})
                            continue
                        frame_b64 = payload.get("frame", "")
                        camera_source = str(payload.get("camera_source") or "mobile-live-ws")
                        save_to_db = bool(payload.get("save", True))
                        img = await asyncio.to_thread(decode_base64_image, frame_b64)
                    else:
                        img = await asyncio.to_thread(decode_base64_image, raw_text)
                else:
                    continue

                result = await infer_and_persist_frame(
                    img=img,
                    manager=model_manager,
                    guardrails_svc=guardrail_service,
                    camera_source=camera_source,
                    input_type="camera",
                    save_to_db=save_to_db,
                )

                await websocket.send_json(
                    {
                        "type": "detections",
                        "count": result["count"],
                        "saved_count": result["saved_count"],
                        "latency_ms": result["latency_ms"],
                        "frame_width": result["frame_width"],
                        "frame_height": result["frame_height"],
                        "detections": [d.model_dump(mode="json") for d in result["detections"]],
                        "notes": result["notes"],
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                    }
                )
            except Exception as exc:
                await websocket.send_json(
                    {
                        "type": "error",
                        "detail": str(exc),
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                    }
                )
    except WebSocketDisconnect:
        pass
