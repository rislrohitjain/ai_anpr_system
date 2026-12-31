# SPEC.md — Technical Specification for `ai_anpr_system`

> **Notice:** THIS PORTAL IS FOR LEARNING PURPOSES ONLY — AI Forward Software Engineer - Rohit Jain  
> Owned & Built by **Rohit Jain** ([https://rohitjain-resume.vercel.app/](https://rohitjain-resume.vercel.app/))

---

## 1. System Overview

`ai_anpr_system` is an end-to-end Automatic Number Plate Recognition (ANPR) platform supporting:
- **Live Camera Scanning** (WebSocket `wss://<host>:7004/ws/live-scan` with automatic HTTP fallback `/api/process-frame`)
- **Media Upload** (standard photos, handwritten/temporary plates, and video frame extraction)
- **Detections Feed (`/plates`)** with KPI summary, search/type/guardrail filters, captured image snapshot links + popup preview modal, and admin deletion
- **Admin AI Studio & Control (`/admin`)** protected by Mobile + 6-digit OTP authentication:
  - Dataset preparation & domain-specific sample capture (camera, photo, handwritten, video)
  - Base YOLOv8n training (`train_base.py`) & domain fine-tuning (`finetune.py`)
  - ONNX & GGUF export (`export_onnx.py`, `export_gguf.py`)
  - ZIP downloads for `base`, `finetuned`, `onnx`, `gguf`, and `all`
  - Hot-reloadable model config, inference hyperparameters, input/output guardrails, admin user authorization, and audit logs

---

## 2. Deployment & Runtime Modes

| Mode | Frontend | API & Inference | Persistence |
|---|---|---|---|
| **Local LAN HTTPS** (`.\start_servers.ps1`) | Angular dev server (`https://<lan-ip>:7003`) | FastAPI REST (`:7002`) + WebSocket worker (`:7004`) using local ONNX + EasyOCR | PostgreSQL (`anpr_system`) + `backend/uploads/plate_snapshots/` |
| **Vercel Standalone** (`https://ai-anpr-system.vercel.app`) | Static Angular build (`frontend/dist/frontend/browser`) | Browser-edge `onnxruntime-web` (`/models/plate_detector.onnx`) + `tesseract.js`; serverless Node API (`frontend/api/index.mjs`) | `/tmp/ai_anpr_store.json` (ephemeral serverless store) |
| **Vercel + Tunneled FastAPI** (`?apiUrl=https://<tunnel>` or `ANPR_BACKEND_URL`) | Vercel static Angular UI | Proxies/routes directly to FastAPI (`:7002`) | PostgreSQL + local filesystem weights & snapshots |

---

## 3. Frontend Routes (`frontend/src/app/app.routes.ts`)

| Route | Component | Auth | Description |
|---|---|---|---|
| `/` | `LiveScannerComponent` | Public (Guest) | Real-time camera stream, torch/facing toggle, bounding box overlay, snapshot capture |
| `/upload` | `MediaUploadComponent` | Public (Guest) | Upload photo, handwritten plate, or video (`?mode=image\|handwritten\|video`) |
| `/plates` | `DetectionsFeedComponent` | Public read / Admin delete | Live plate registry, filters, KPIs, **View Image** link + modal popup preview |
| `/guide` | `PortalGuideComponent` | Public | Bilingual (English / हिंदी) Guest & Admin usage guide |
| `/flows` | `FlowDiagramsComponent` | Public (Local) | System & role workflow diagrams |
| `/login` | `AdminLoginComponent` | Public | Mobile + 6-digit OTP login & demo sample login buttons |
| `/admin` | `AdminControlComponent` | `adminAuthGuard` | Model Studio, ZIP downloads, Local/Cloud config, Hyperparameters, Guardrails, Audit Logs, API Catalog |

---

## 4. REST & WebSocket API Contract

### 4.1 System & Docs
- `GET /api/health` — Returns `{ app_name, status, postgres_connected, onnx_model_loaded, onnx_model_path, ocr_engine, ws_worker_reachable, timestamp }`.
- `GET /api/runtime-config` (Vercel serverless) — Public active `modelConfig`, `hyperparameters`, `guardrails` for browser-edge inference.
- `GET /docs`, `GET /openapi.json` (and `/api/docs`, `/api/openapi.json` on Vercel) — Interactive Swagger UI and OpenAPI 3.x specification.
- `GET /ws/health` (Port `7004`) — WebSocket inference worker health.

### 4.2 Authentication (Mobile + 6-Digit OTP)
- `POST /api/auth/request-otp` — Body: `{ "mobile_number": "9876543210" }`. Returns `{ sent, mobile_number, expires_in_sec, message, dev_otp_hint }`.
- `POST /api/auth/verify-otp` — Body: `{ "mobile_number": "9876543210", "otp_code": "123456" }`. Returns `{ access_token, token_type, admin }`.
- `GET /api/auth/me` *(Bearer)* — Returns current `AdminIdentity`.
- `POST /api/auth/logout` — Revokes current session token.

### 4.3 Inference & Detections
- `POST /api/detect-image` (`multipart/form-data`: `file`, `camera_source`, `input_type`) — Detects plates, applies guardrails & dedupe, saves snapshot, returns `DetectImageResponse`.
- `POST /api/process-frame` (JSON `{ frame, camera_source, input_type, save }` or `multipart/form-data`) — Single-frame HTTP fallback for live camera.
- `POST /api/upload-video` (`multipart/form-data`: `file`, `camera_source`) — Starts async video frame extraction job.
- `GET /api/video-jobs/{job_id}` — Polls `VideoJobStatus`.
- `WS /ws/live-scan` (Port `7004`) — Accepts binary image bytes or JSON `{ frame, camera_source, save }`, streams `detections` / `error` payloads.
- `GET /api/plates` (`search`, `input_type`, `guardrail_status`, `limit`, `offset`) — Returns `PlatesListResponse` with `image_url` when snapshot exists.
- `POST /api/plates` (Vercel serverless) — Persists browser-edge ONNX detection and optional `image_data_url` snapshot.
- `GET /api/plates/{plate_id}/image` — Serves JPEG snapshot (`image/jpeg`) for the detection popup and direct view.
- `DELETE /api/plates/{plate_id}` *(Bearer)* — Deletes plate record and snapshot file, audit-logged.
- `GET /api/dashboard/stats` — Returns aggregate KPIs (`total_detections`, `flagged_detections`, `detections_today`, `avg_confidence`, `unique_plates`, `breakdown_by_type`).

### 4.4 Admin & ML Studio *(Bearer Required)*
- `POST /api/admin/users` — Upsert authorized admin mobile number.
- `GET` / `PUT /api/admin/model-config` — Read/update active model path, base path, deployment target (`local`/`cloud`), export format (`onnx`/`gguf`), OCR engine, and local Ollama settings.
- `GET` / `PUT /api/admin/hyperparameters` — Read/update `conf_threshold`, `iou_threshold`, `imgsz`, `frame_skip`, `dedupe_window_sec`, `ocr_min_confidence`, `max_detections`, `rotation_correction`.
- `GET` / `PUT /api/admin/guardrails` — Read/update `min_plate_length`, `max_plate_length`, `allowed_regex`, `indian_plate_strict_mode`, `block_duplicate_within_sec`, `max_upload_size_mb`, `auto_flag_low_conf_below`, `rate_limit_per_min`.
- `GET /api/admin/audit-logs` (`limit`, `offset`) — Returns paginated audit history.
- `POST /api/admin/reload` — Hot-reloads ONNX weights and runtime DB config.
- `GET /api/admin/ml/status` — Dataset counts, domain samples, ML job state, and model artifact availability/sizes.
- `POST /api/admin/ml/prepare-dataset` — Triggers `download_and_prepare.py`.
- `POST /api/admin/ml/train-base` — Triggers `train_base.py`.
- `POST /api/admin/ml/finetune-domain` — Triggers `finetune.py`.
- `POST /api/admin/ml/convert` — Triggers `export_onnx.py` or `export_gguf.py`.
- `POST /api/admin/ml/domain-samples/image` / `video` — Adds auto-labeled domain training samples.
- `GET /api/admin/ml/download/{model_type}` (`base` | `finetuned` | `onnx` | `gguf` | `all`) — Streams a `.zip` archive (`application/zip`) containing requested weights, training metadata/Modelfile, and `manifest.json`.

---

## 5. Database Schema (`backend/init_db.sql`)

PostgreSQL tables:
- `detected_plates` — Detected plate number, confidence, camera source, input type (`image|video|camera|handwritten`), `is_flagged`, `guardrail_status`, `detected_at`.
- `model_configs` — Active detector config, deployment target, OCR engine, local LLM settings.
- `hyperparameters` — Runtime detector & OCR thresholds.
- `guardrails` — Plate validation rules & rate limiting.
- `audit_logs` — JSONB audit trail for admin operations and deletions.
- `admin_users`, `admin_otps`, `admin_sessions` — Mobile + OTP authentication and 24-hour Bearer sessions.
