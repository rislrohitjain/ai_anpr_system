# `ai_anpr_system` (`anpr_system`)

End-to-end, local-only **Automatic Number Plate Recognition (ANPR)** monorepo powered by a custom-trained **YOLOv8n ONNX** model, **EasyOCR**, **PostgreSQL Stored Procedures (`sp_*`)**, **Async FastAPI + WebSockets**, and a **mobile-first Angular standalone frontend**.

## Architecture & Ports

| Port | Service | Path |
|---|---|---|
| `7002` | Async FastAPI REST API | `backend/app/main.py` |
| `7003` | Mobile-First Angular Standalone App | `frontend/` |
| `7004` | Async WebSocket Live Inference Worker | `backend/app/ws_worker.py` |
| `7005` | Optional ML Training & Dataset Service | `ml_pipeline/ml_service.py` |

> **Own-Model-Only Rule:** Inference runs strictly locally using our trained ONNX model (`ml_pipeline/weights/plate_detector.onnx`) and local EasyOCR (plus optional localhost-only Ollama/GGUF post-processing). Zero external cloud vision APIs are used.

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

Download the Hugging Face Indian Number Plates dataset (`Dataclusterlabspvtltd/indian-number-plates-dataset`), convert Pascal VOC XML to YOLOv8 format, train from scratch, fine-tune with heavy augmentation, and export to simplified ONNX:

```powershell
cd ml_pipeline
uv sync
uv run download_and_prepare.py
uv run train_base.py --epochs 40 --batch 16 --imgsz 640
uv run finetune.py --epochs 50 --batch 16 --imgsz 640 --degrees 22 --mosaic 0.85
uv run export_onnx.py --imgsz 640
```

### Optional: ML Training & Dataset Management Service (Port `7005`)

```powershell
cd ml_pipeline
uv run uvicorn ml_service:app --host 0.0.0.0 --port 7005 --reload
```

### Optional: Local GGUF / Ollama OCR Refinement

1. Quantize a local vision/text model to GGUF via `llama.cpp` and load it into local Ollama:
   `ollama create anpr-local-ocr -f Modelfile`
2. In the Angular Admin Control tab, set `local_llm_enabled = true`, `local_llm_model_name = "anpr-local-ocr"`, and `local_llm_endpoint = "http://localhost:11434"`, then click **Save & Hot-Reload Model Config**.

---

## 3. Async Backend & WebSocket Worker (`backend/`) — Managed with `uv`

```powershell
cd backend
Copy-Item .env.example .env
uv sync
```

Start the **Main API** on port `7002` bound to your local LAN IP (Terminal 1):

```powershell
cd backend
$LOCAL_IP = (Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -ne $null } | Select-Object -First 1).IPv4Address.IPAddress
$env:SERVER_HOST = $LOCAL_IP
uv run uvicorn app.main:app --host $LOCAL_IP --port 7002 --reload
```

Start the **WebSocket Live Scanner Worker** on port `7004` bound to your local LAN IP (Terminal 2):

```powershell
cd backend
$LOCAL_IP = (Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -ne $null } | Select-Object -First 1).IPv4Address.IPAddress
$env:SERVER_HOST = $LOCAL_IP
uv run uvicorn app.ws_worker:app --host $LOCAL_IP --port 7004 --reload
```

---

## 4. Mobile-First Angular Frontend (`frontend/` — Port `7003`)

```powershell
cd frontend
npm install
$LOCAL_IP = (Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -ne $null } | Select-Object -First 1).IPv4Address.IPAddress
npx ng serve --host $LOCAL_IP --port 7003
```

Or launch all services together using the root launcher script:

```powershell
.\start_servers.ps1
```

Open `http://<your-local-ip>:7003` (e.g., `http://172.18.177.164:7003`).

> **LAN / Mobile Camera HTTPS Note (`getUserMedia`):** Mobile browsers require a secure context (`https://`) for `navigator.mediaDevices.getUserMedia`. Generate the local SAN TLS certificate once with `backend\.venv\Scripts\python.exe generate_certs.py` and run `.\start_servers.ps1` to serve Frontend (`https://<ip>:7003`), API (`https://<ip>:7002`), and WebSocket (`wss://<ip>:7004/ws/live-scan`) over TLS. On first visit in your browser, accept the self-signed certificate for `:7003`, `:7002`, and `:7004` (or use the **Native Camera Snap** button in Live Scan / **Upload Media**).
