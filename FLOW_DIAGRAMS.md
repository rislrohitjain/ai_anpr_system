# ai_anpr_system — Usage Flow Diagrams (Local Only)

> **Scope:** Local documentation & interactive portal guide (`https://192.168.137.1:7003/flows`).  
> Keeps local LAN architecture diagrams separate from the public Vercel deployment.

---

## 1. Live Video / Camera Stream Flow

Real-time webcam or mobile HTTPS camera feed captured on the Angular scanner (`/scanner` or `/`) and processed frame-by-frame over WebSocket (`wss://192.168.137.1:7004/ws/live-scan`) with automatic REST fallback (`https://192.168.137.1:7002/api/process-frame`).

```mermaid
flowchart LR
    A["User Opens Live Scanner (HTTPS :7003)"] --> B{"Browser Camera Permission (getUserMedia)"}
    B -- "Allowed (Back / Front Camera)" --> C["Capture Video Frame to Canvas (JPEG)"]
    B -- "Denied / Non-HTTPS" --> E["Prompt HTTPS LAN Cert or Upload Fallback"]
    C --> D{"WSS Socket Connected (:7004)?"}
    D -- "Yes (Primary)" --> F["Send Frame via wss://192.168.137.1:7004/ws/live-scan"]
    D -- "No (Fallback)" --> G["POST Frame to https://192.168.137.1:7002/api/process-frame"]
    F --> H["Run ONNX Detector (_run_onnx_sync)"]
    G --> H
    H --> I["Deskew & Contrast Boost (_deskew_plate + _enhance_for_ocr)"]
    I --> J["EasyOCR + Fallback Proposals (_fallback_ocr_proposals_sync)"]
    J --> K{"Dedupe Check (sp_check_recent_duplicate)"}
    K -- "New Plate" --> L["Insert Record (sp_insert_detected_plate)"]
    K -- "Recent Duplicate" --> M["Skip Duplicate Insert"]
    L --> N["Render Live Bounding Boxes & History Feed"]
    M --> N
```

---

## 2. Upload Video & Photo Image Flow

Asynchronous video file processing and single-photo plate detection from `/upload`.

```mermaid
flowchart TD
    U1["Open Upload Page (https://192.168.137.1:7003/upload)"] --> U2{"Select Media Type"}
    U2 -- "Photo Image (.jpg / .png / .webp)" --> P1["POST /api/detect-image (:7002)"]
    P1 --> P2["Run ONNX Detector (plate_detector.onnx)"]
    P2 --> P3{"Plate Region Found?"}
    P3 -- "Yes" --> P4["Crop -> Deskew -> Enhance -> EasyOCR"]
    P3 -- "No" --> P5["Run Multi-Scale & Contrast Fallback Proposals"]
    P4 --> P6["Optional Localhost LLM Cleanup (_refine_with_local_llm)"]
    P5 --> P6
    P6 --> P7["Save Plate via sp_insert_detected_plate (PostgreSQL)"]
    P7 --> P8["Return Cropped Preview, Plate Text & Timing"]

    U2 -- "Video File (.mp4 / .mov / .avi)" --> V1["POST /api/upload-video (:7002)"]
    V1 --> V2["Create Background Job & Return job_id"]
    V2 --> V3["UI Polls GET /api/video-jobs/{job_id}"]
    V3 --> V4["Sample Video Frames via OpenCV"]
    V4 --> V5["Run ONNX + OCR + sp_check_recent_duplicate"]
    V5 --> V6["Insert Unique Plates via sp_insert_detected_plate"]
    V6 --> V7["Stream Progress % & Final Detections to UI"]
```

---

## 3. Handwritten, Temporary & Society Sticker Plate Flow

How non-standard, handwritten paper/cardboard plates, chalk/marker boards, and **Society Parking** windscreen stickers are captured, enhanced, and learned via domain fine-tuning.

```mermaid
flowchart LR
    H1["Capture Handwritten / Temporary / Society Sticker"] --> H2["Photo Upload (/upload) or Live Scanner (/scanner)"]
    H2 --> H3["ONNX Primary Scan (_run_onnx_sync)"]
    H3 --> H4{"Standard Plate Detected?"}
    H4 -- "No / Low Confidence" --> H5["Fallback Region Proposals (_fallback_ocr_proposals_sync)"]
    H4 -- "Yes" --> H6["Perspective Deskew (_deskew_plate)"]
    H5 --> H6
    H6 --> H7["CLAHE + Adaptive Contrast Boost (_enhance_for_ocr)"]
    H7 --> H8["EasyOCR Character Recognition"]
    H8 --> H9{"Local Ollama Enabled?"}
    H9 -- "Yes (localhost only)" --> H10["Refine Alphanumeric Format (_refine_with_local_llm)"]
    H9 -- "No" --> H11["Save Detection via sp_insert_detected_plate"]
    H10 --> H11
    H11 --> H12["Society Parking Training Loop (/admin -> ML Studio)"]
    H12 --> H13["Curate & Label Samples -> Fine-Tune Base Model -> Hot-Reload"]
```

---

## 4. Admin Mobile + OTP Login & Model Studio Flow

Passwordless administrator authentication (`Mobile + OTP`), database audit logging, and live ONNX / GGUF model management.

```mermaid
flowchart TD
    A1["Open /login (Guest Demo or Admin Mobile)"] --> A2["POST /api/auth/request-otp (:7002)"]
    A2 --> A3["Generate 6-Digit OTP (Logged via sp_log_audit)"]
    A3 --> A4["Enter OTP & Submit POST /api/auth/verify-otp"]
    A4 --> A5["Validate via sp_verify_admin_otp -> Issue Session Token"]
    A5 --> A6["Navigate to /admin (Protected by sp_validate_admin_session)"]
    A6 --> A7{"Choose Admin Studio Action"}
    A7 -- "Prepare & Label" --> A8["/api/admin/ml/prepare-dataset (Society / Handwritten / Plate Samples)"]
    A7 -- "Fine-Tune Model" --> A9["Train Custom Weights from Base Model"]
    A7 -- "Export Format" --> A10["Convert Weights to ONNX / GGUF for Local or Cloud"]
    A7 -- "Activate Live" --> A11["POST /api/admin/reload -> Swap Live plate_detector.onnx"]
    A7 -- "Audit & API Docs" --> A12["Inspect /api/plates & Swagger Docs (:7002/docs)"]
```

---

## Local Service Ports & Database Map

| Component | Local Address | Role |
| :--- | :--- | :--- |
| Angular Frontend UI | `https://192.168.137.1:7003` | Scanner, Upload, History, Local Flows (`/flows`), Admin Studio |
| FastAPI REST Backend | `https://192.168.137.1:7002` | Detection APIs, OTP Auth, ML Studio, Swagger (`/docs`) |
| WebSocket Live Worker | `wss://192.168.137.1:7004/ws/live-scan` | Low-latency live frame inference |
| PostgreSQL Database | `127.0.0.1:5432` (`anpr_system`) | Stored procedures (`sp_insert_detected_plate`, `sp_get_plates`, `sp_verify_admin_otp`, `sp_validate_admin_session`, `sp_log_audit`) |
