# `ai_anpr_system` (`anpr_system`)

> **THIS PORTAL IS FOR LEARNING PURPOSES ONLY** — AI Forward Software Engineer - Rohit Jain  
> Owned & Built by **[Rohit Jain](https://rohitjain-resume.vercel.app/)** • https://rohitjain-resume.vercel.app/

End-to-end **Automatic Number Plate Recognition (ANPR)** monorepo powered by a custom-trained **YOLOv8n ONNX** detector, **EasyOCR** (plus browser-edge `onnxruntime-web` + `tesseract.js` for Vercel standalone), **PostgreSQL Stored Procedures (`sp_*`)**, **Async FastAPI + WebSockets**, and a **mobile-first Angular 21 standalone frontend**.

- **Architecture & Technical Spec:** [SPEC.md](SPEC.md)
- **Agent & Contributor Rules:** [AGENT.md](AGENT.md)

---

## Architecture & Ports

| Port / Route | Service | Path |
|---|---|---|
| `7002` | Async FastAPI REST API + Swagger UI (`/docs`) | `backend/app/main.py` |
| `7003` | Mobile-First Angular Standalone App | `frontend/` |
| `7004` | Async WebSocket Live Inference Worker | `backend/app/ws_worker.py` |
| `7005` | Optional ML Training & Dataset Service | `ml_pipeline/ml_service.py` |
| Vercel `/api/*` | Serverless Edge API + Swagger UI (`/docs`) | `frontend/api/index.mjs` |

> **Own-Model-Only Rule:** Inference runs locally using our trained ONNX model (`ml_pipeline/weights/plate_detector.onnx`) and EasyOCR (or browser-side `onnxruntime-web` + `tesseract.js`), with optional localhost-only Ollama/GGUF post-processing. Zero external cloud vision APIs are called.

---

## Key Features

- **Live Camera Scanner (`/`):** Rear/front camera streaming over WebSocket (`:7004`) with automatic HTTP fallback (`/api/process-frame`), torch toggle, live bounding boxes, and instant capture.
- **Media Upload (`/upload`):** Photo, handwritten/temporary plate, and async video frame scanning with annotated bounding boxes.
- **Detections Feed (`/plates`):** Real-time KPI cards, search, input-type & guardrail filters, **captured snapshot image links with popup preview modal** (`/api/plates/{id}/image`), and Admin-only delete moderation.
- **Admin AI Studio & Control (`/admin`):**
  - Mobile + 6-digit OTP authentication (demo/seeded admins: `9876543210`, `9876501234`).
  - **Model Studio:** Dataset prep, from-scratch Base YOLOv8n training, Domain-Specific trend fine-tuning (camera/photo/handwritten/video samples), and ONNX / GGUF export.
  - **ZIP Model Downloads:** One-click `.zip` downloads for **Base Model**, **Fine-Tuned Model**, **ONNX**, **GGUF Bundle**, or **All Models** (`/api/admin/ml/download/{model_type}`).
  - **Hot-Reloadable Config:** Live updates for model paths, hyperparameters, guardrails, admin users, and audit logs.
- **Bilingual Portal Guide (`/guide`):** Step-by-step Guest and Admin documentation in English and हिंदी.

---

## 1. PostgreSQL Setup (`anpr_system`)

Create the database (`postgres` / `Admin@123` on `localhost:5432`) and execute `backend/init_db.sql`:

```powershell
$env:PGPASSWORD="Admin@123"
psql -h localhost -p 5432 -U postgres -c "CREATE DATABASE anpr_system;"
psql -h localhost -p 5432 -U postgres -d anpr_system -f backend/init_db.sql
```

---

## 2. ML Pipeline (`ml_pipeline/`) — Managed with `uv`

Download the Hugging Face Indian Number Plates dataset (`Dataclusterlabspvtltd/indian-number-plates-dataset`), convert Pascal VOC XML to YOLOv8 format, train from scratch, fine-tune with heavy augmentation, and export to simplified ONNX / GGUF:

```powershell
cd ml_pipeline
uv sync
uv run download_and_prepare.py
uv run train_base.py --epochs 40 --batch 16 --imgsz 640
uv run finetune.py --epochs 50 --batch 16 --imgsz 640 --degrees 22 --mosaic 0.85
uv run export_onnx.py --imgsz 640
uv run export_gguf.py --quant Q4_K_M --model-name anpr-local-ocr
```

### Optional: ML Training & Dataset Service (Port `7005`)

```powershell
cd ml_pipeline
uv run uvicorn ml_service:app --host 0.0.0.0 --port 7005 --reload
```

### Optional: Local GGUF / Ollama OCR Refinement

1. Quantize a local vision/text model to GGUF via `llama.cpp` and load it into local Ollama:
   `ollama create anpr-local-ocr -f weights/Modelfile.anpr`
2. In Admin **Local / Cloud Config**, set `local_llm_enabled = true`, `local_llm_model_name = "anpr-local-ocr"`, and `local_llm_endpoint = "http://localhost:11434"`, then click **Save & Hot-Reload Deployment Config**.

---

## 3. Running Locally Over HTTPS/WSS (`backend/` + `frontend/`)

Generate local SAN TLS certificates once and start all services (`:7002`, `:7004`, `:7003`):

```powershell
backend\.venv\Scripts\python.exe generate_certs.py
.\start_servers.ps1
```

Or run services individually:

```powershell
# Terminal 1: FastAPI REST API (:7002)
cd backend
uv sync
uv run uvicorn app.main:app --host 0.0.0.0 --port 7002 --reload

# Terminal 2: WebSocket Live Worker (:7004)
cd backend
uv run uvicorn app.ws_worker:app --host 0.0.0.0 --port 7004 --reload

# Terminal 3: Angular Frontend (:7003)
cd frontend
npm install
npm start
```

> **Mobile Camera HTTPS Note:** `navigator.mediaDevices.getUserMedia` requires HTTPS on non-localhost devices. `.\start_servers.ps1` configures TLS across `:7003`, `:7002`, and `:7004` using `certs/lan-cert.pem`. Accept the self-signed certificate on first visit or use the native camera upload capture.

---

## 4. Vercel Cloud Deployment (`frontend/`)

`frontend/` is configured via `frontend/vercel.json` and `frontend/api/index.mjs`:
- **Standalone Mode:** Serves the Angular SPA, `/models/plate_detector.onnx`, in-browser ONNX + Tesseract.js inference, `/api/health`, `/docs` (Swagger UI), `/openapi.json`, `/api/plates/{id}/image`, and ZIP downloads for `onnx`, `gguf`, and `all`.
- **Tunneled FastAPI Mode:** Expose local port `7002` over HTTPS (Cloudflare Tunnel / ngrok) and either:
  - Open `https://<your-vercel-app>/?apiUrl=https://<your-tunnel-url>`, or
  - Set `ANPR_BACKEND_URL=https://<your-tunnel-url>` in Vercel Environment Variables so `/api/*` proxies directly to your Python backend.
