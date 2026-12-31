"""Async ANPR inference pipeline using our local ONNX model, OpenCV, EasyOCR, and optional local Ollama."""

from __future__ import annotations

import asyncio
import base64
import ipaddress
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import cv2
import httpx
import numpy as np

from app.config import get_settings
from app.database import AsyncSessionLocal
from app.guardrails import GuardrailService
from app.model_manager import ModelManager
from app.schemas import BoundingBox, InputType, PlateDetectionItem
from app.sp_repository import StoredProcedureRepository

OCR_ALLOWLIST = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"


def _save_plate_snapshot_sync(
    img: np.ndarray,
    plate_id: int,
    bbox: dict[str, int],
    plate_text: str,
    is_flagged: bool,
) -> Path | None:
    """Save an annotated JPEG snapshot for a persisted plate detection."""
    if img is None or img.size == 0:
        return None
    snap_dir = get_settings().upload_path / "plate_snapshots"
    snap_dir.mkdir(parents=True, exist_ok=True)
    target = snap_dir / f"plate_{plate_id}.jpg"

    canvas = img.copy()
    h, w = canvas.shape[:2]
    x1 = max(0, min(w - 1, int(bbox.get("x1", 0))))
    y1 = max(0, min(h - 1, int(bbox.get("y1", 0))))
    x2 = max(0, min(w, int(bbox.get("x2", 0))))
    y2 = max(0, min(h, int(bbox.get("y2", 0))))

    if x2 > x1 and y2 > y1:
        color = (0, 180, 255) if is_flagged else (16, 185, 129)
        cv2.rectangle(canvas, (x1, y1), (x2, y2), color, 3)
        label = plate_text or "PLATE"
        cv2.putText(
            canvas,
            label,
            (x1, max(24, y1 - 8)),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.75,
            color,
            2,
            cv2.LINE_AA,
        )

    if w > 1280:
        scale = 1280.0 / w
        canvas = cv2.resize(
            canvas,
            (1280, max(1, int(round(h * scale)))),
            interpolation=cv2.INTER_AREA,
        )

    ok, encoded = cv2.imencode(".jpg", canvas, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
    if not ok:
        return None
    target.write_bytes(encoded.tobytes())
    return target


def decode_image_bytes(image_bytes: bytes) -> np.ndarray:
    """Decode raw JPEG/PNG/WebP bytes into a BGR OpenCV image."""
    arr = np.frombuffer(image_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("Unable to decode image bytes.")
    return img


def decode_base64_image(data: str) -> np.ndarray:
    """Decode a base64 string or data URL into a BGR OpenCV image."""
    payload = data.strip()
    if "," in payload and payload.lower().startswith("data:"):
        payload = payload.split(",", 1)[1]
    raw = base64.b64decode(payload, validate=False)
    return decode_image_bytes(raw)


def _letterbox(
    img: np.ndarray,
    new_shape: tuple[int, int] = (640, 640),
    color: tuple[int, int, int] = (114, 114, 114),
) -> tuple[np.ndarray, float, tuple[float, float]]:
    """Resize and pad image while keeping aspect ratio (YOLOv8 letterbox)."""
    h, w = img.shape[:2]
    target_h, target_w = new_shape
    scale = min(target_w / w, target_h / h)
    unpad_w, unpad_h = int(round(w * scale)), int(round(h * scale))
    dw = (target_w - unpad_w) / 2.0
    dh = (target_h - unpad_h) / 2.0

    if (w, h) != (unpad_w, unpad_h):
        resized = cv2.resize(img, (unpad_w, unpad_h), interpolation=cv2.INTER_LINEAR)
    else:
        resized = img

    top = int(round(dh - 0.1))
    bottom = int(round(dh + 0.1))
    left = int(round(dw - 0.1))
    right = int(round(dw + 0.1))
    padded = cv2.copyMakeBorder(
        resized, top, bottom, left, right, cv2.BORDER_CONSTANT, value=color
    )
    if padded.shape[:2] != (target_h, target_w):
        padded = cv2.resize(padded, (target_w, target_h), interpolation=cv2.INTER_LINEAR)
    return padded, scale, (dw, dh)


def _deskew_plate(crop: np.ndarray) -> np.ndarray:
    """Correct mild tilt/skew on angled or handwritten plates."""
    if crop.size == 0 or min(crop.shape[:2]) < 16:
        return crop
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    blur = cv2.GaussianBlur(gray, (3, 3), 0)
    edges = cv2.Canny(blur, 50, 150)
    coords = np.column_stack(np.where(edges > 0))
    if len(coords) < 25:
        return crop

    rect = cv2.minAreaRect(coords[:, ::-1].astype(np.float32))
    angle = rect[-1]
    if angle < -45:
        angle = 90 + angle
    elif angle > 45:
        angle = angle - 90

    if abs(angle) < 1.5 or abs(angle) > 25.0:
        return crop

    h, w = crop.shape[:2]
    matrix = cv2.getRotationMatrix2D((w / 2.0, h / 2.0), angle, 1.0)
    return cv2.warpAffine(
        crop, matrix, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE
    )


def _enhance_for_ocr(crop: np.ndarray) -> np.ndarray:
    """Upscale and apply CLAHE contrast enhancement for clearer OCR on plates."""
    h, w = crop.shape[:2]
    if w < 220:
        factor = 220.0 / max(1, w)
        crop = cv2.resize(
            crop,
            (int(w * factor), max(32, int(h * factor))),
            interpolation=cv2.INTER_CUBIC,
        )
    lab = cv2.cvtColor(crop, cv2.COLOR_BGR2LAB)
    l_chan, a_chan, b_chan = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(8, 8))
    cl = clahe.apply(l_chan)
    merged = cv2.merge((cl, a_chan, b_chan))
    return cv2.cvtColor(merged, cv2.COLOR_LAB2BGR)


def _read_plate_ocr_sync(
    crop: np.ndarray,
    ocr_reader: Any,
    ocr_min_conf: float,
    rotation_correction: bool,
) -> tuple[str, float]:
    """Run local EasyOCR on a cropped plate region (including multi-line sorting)."""
    if ocr_reader is None or crop.size == 0:
        return "", 0.0

    work = _deskew_plate(crop) if rotation_correction else crop
    candidates = [work, _enhance_for_ocr(work)]

    best_text = ""
    best_conf = 0.0

    for variant in candidates:
        rgb = cv2.cvtColor(variant, cv2.COLOR_BGR2RGB)
        results = ocr_reader.readtext(rgb, allowlist=OCR_ALLOWLIST, detail=1, paragraph=False)
        if not results:
            continue

        filtered = [r for r in results if float(r[2]) >= ocr_min_conf]
        if not filtered:
            filtered = results

        # Sort multi-line Indian plates top-to-bottom (by line bucket), then left-to-right
        h_crop = max(1, variant.shape[0])
        line_bucket = max(10, int(h_crop * 0.35))
        filtered.sort(
            key=lambda item: (
                int(min(pt[1] for pt in item[0]) // line_bucket),
                min(pt[0] for pt in item[0]),
            )
        )

        combined_text = "".join(str(item[1]).strip() for item in filtered)
        avg_conf = float(sum(float(item[2]) for item in filtered) / len(filtered))

        if len(combined_text) >= 4 and (avg_conf > best_conf or len(best_text) < 4):
            best_text = combined_text
            best_conf = avg_conf
        elif not best_text and combined_text:
            best_text = combined_text
            best_conf = avg_conf

    return best_text, best_conf


def _run_onnx_sync(
    img: np.ndarray,
    manager: ModelManager,
) -> list[dict[str, Any]]:
    """Run local ONNX YOLOv8 plate detection + EasyOCR synchronously inside a worker thread."""
    if manager.ort_session is None:
        raise RuntimeError(
            f"Own ONNX model is not loaded (expected at {manager.resolved_model_path})."
        )

    hp = manager.hyperparameters
    orig_h, orig_w = img.shape[:2]

    inp_shape = manager.ort_input_shape
    if (
        len(inp_shape) == 4
        and isinstance(inp_shape[2], int)
        and isinstance(inp_shape[3], int)
    ):
        target_h, target_w = int(inp_shape[2]), int(inp_shape[3])
    else:
        target_h = target_w = int(hp.imgsz)

    padded, scale, (pad_x, pad_y) = _letterbox(img, (target_h, target_w))
    blob = cv2.cvtColor(padded, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    blob = np.transpose(blob, (2, 0, 1))[None, ...]

    outputs = manager.ort_session.run(None, {manager.ort_input_name: blob})
    raw_pred = outputs[0]
    if raw_pred.ndim == 3:
        raw_pred = raw_pred[0]
    if raw_pred.shape[0] < raw_pred.shape[1] and raw_pred.shape[0] <= 64:
        preds = raw_pred.T
    else:
        preds = raw_pred

    if preds.shape[1] < 5:
        return []

    class_scores = preds[:, 4:].max(axis=1)
    mask = class_scores >= hp.conf_threshold
    filtered_preds = preds[mask]
    filtered_scores = class_scores[mask]

    if len(filtered_preds) == 0:
        return []

    boxes_xywh: list[list[float]] = []
    scores_list: list[float] = []
    for row, score in zip(filtered_preds, filtered_scores):
        cx, cy, bw, bh = float(row[0]), float(row[1]), float(row[2]), float(row[3])
        x1 = cx - bw / 2.0
        y1 = cy - bh / 2.0
        boxes_xywh.append([x1, y1, bw, bh])
        scores_list.append(float(score))

    indices = cv2.dnn.NMSBoxes(
        bboxes=boxes_xywh,
        scores=scores_list,
        score_threshold=float(hp.conf_threshold),
        nms_threshold=float(hp.iou_threshold),
    )

    if len(indices) == 0:
        return []

    flat_indices = [int(i[0]) if isinstance(i, (list, tuple, np.ndarray)) else int(i) for i in indices]
    flat_indices.sort(key=lambda idx: scores_list[idx], reverse=True)
    flat_indices = flat_indices[: hp.max_detections]

    detections: list[dict[str, Any]] = []
    for idx in flat_indices:
        x1_pad, y1_pad, bw_pad, bh_pad = boxes_xywh[idx]
        x2_pad = x1_pad + bw_pad
        y2_pad = y1_pad + bh_pad

        x1 = int(max(0, min(orig_w - 1, round((x1_pad - pad_x) / scale))))
        y1 = int(max(0, min(orig_h - 1, round((y1_pad - pad_y) / scale))))
        x2 = int(max(x1 + 1, min(orig_w, round((x2_pad - pad_x) / scale))))
        y2 = int(max(y1 + 1, min(orig_h, round((y2_pad - pad_y) / scale))))

        pad_w = int((x2 - x1) * 0.06)
        pad_h = int((y2 - y1) * 0.08)
        cx1 = max(0, x1 - pad_w)
        cy1 = max(0, y1 - pad_h)
        cx2 = min(orig_w, x2 + pad_w)
        cy2 = min(orig_h, y2 + pad_h)
        crop = img[cy1:cy2, cx1:cx2]

        ocr_text, ocr_conf = _read_plate_ocr_sync(
            crop=crop,
            ocr_reader=manager.ocr_reader,
            ocr_min_conf=float(hp.ocr_min_confidence),
            rotation_correction=bool(hp.rotation_correction),
        )

        det_conf = float(scores_list[idx])
        combined_conf = float(round((0.4 * det_conf + 0.6 * ocr_conf) if ocr_conf > 0 else det_conf, 4))

        detections.append(
            {
                "bbox": {"x1": x1, "y1": y1, "x2": x2, "y2": y2},
                "detector_confidence": round(det_conf, 4),
                "ocr_confidence": round(ocr_conf, 4),
                "confidence": combined_conf,
                "raw_ocr_text": ocr_text,
                "crop": crop,
            }
        )

    return detections


def _fallback_ocr_proposals_sync(
    img: np.ndarray,
    manager: ModelManager,
) -> list[dict[str, Any]]:
    """Local EasyOCR plate-region proposal fallback when ONNX finds 0 boxes (e.g. close-ups/handwritten)."""
    if manager.ocr_reader is None:
        return []

    orig_h, orig_w = img.shape[:2]
    max_side = max(orig_h, orig_w)
    scale = min(1.0, 1280.0 / max(1, max_side))
    work = (
        cv2.resize(img, (max(1, int(orig_w * scale)), max(1, int(orig_h * scale))), interpolation=cv2.INTER_AREA)
        if scale < 1.0
        else img
    )
    rgb = cv2.cvtColor(work, cv2.COLOR_BGR2RGB)
    raw_hits = manager.ocr_reader.readtext(rgb, allowlist=OCR_ALLOWLIST, detail=1, paragraph=False)
    if not raw_hits:
        return []

    ocr_min = max(0.2, float(manager.hyperparameters.ocr_min_confidence))
    min_len = max(3, int(manager.guardrails.min_plate_length))
    max_len = int(manager.guardrails.max_plate_length)

    tokens: list[dict[str, Any]] = []
    for pts, txt, conf in raw_hits:
        clean = "".join(ch for ch in str(txt).upper() if ch.isalnum())
        if not clean or clean in {"IND", "INDIA"} or float(conf) < ocr_min:
            continue
        xs = [float(p[0]) / scale for p in pts]
        ys = [float(p[1]) / scale for p in pts]
        x1, y1, x2, y2 = int(max(0, min(xs))), int(max(0, min(ys))), int(min(orig_w, max(xs))), int(min(orig_h, max(ys)))
        tokens.append(
            {
                "text": clean,
                "conf": float(conf),
                "x1": x1,
                "y1": y1,
                "x2": x2,
                "y2": y2,
                "cx": (x1 + x2) / 2.0,
                "cy": (y1 + y2) / 2.0,
                "h": max(1, y2 - y1),
                "w": max(1, x2 - x1),
            }
        )

    if not tokens:
        return []

    # Group stacked two-line Indian plate tokens or horizontally adjacent fragments
    used: set[int] = set()
    groups: list[list[dict[str, Any]]] = []
    for i, tok in enumerate(tokens):
        if i in used:
            continue
        grp = [tok]
        used.add(i)
        for j, other in enumerate(tokens):
            if j in used:
                continue
            ref_h = max(tok["h"], other["h"])
            ref_w = max(tok["w"], other["w"])
            dx = abs(tok["cx"] - other["cx"])
            dy = abs(tok["cy"] - other["cy"])
            if dx <= max(ref_w * 1.4, ref_h * 4.0) and dy <= ref_h * 2.6:
                grp.append(other)
                used.add(j)
        groups.append(grp)

    proposals: list[dict[str, Any]] = []
    for grp in groups:
        avg_h = max(10, int(sum(t["h"] for t in grp) / len(grp)))
        grp.sort(key=lambda t: (int(t["y1"] // max(10, int(avg_h * 0.8))), t["x1"]))
        merged_text = "".join(t["text"] for t in grp)
        if len(merged_text) < min_len or len(merged_text) > max_len:
            continue
        # Require at least one digit for a license plate candidate
        if not any(ch.isdigit() for ch in merged_text):
            continue

        avg_conf = float(sum(t["conf"] for t in grp) / len(grp))
        gx1 = min(t["x1"] for t in grp)
        gy1 = min(t["y1"] for t in grp)
        gx2 = max(t["x2"] for t in grp)
        gy2 = max(t["y2"] for t in grp)
        proposals.append(
            {
                "bbox": {"x1": gx1, "y1": gy1, "x2": gx2, "y2": gy2},
                "detector_confidence": round(avg_conf * 0.85, 4),
                "ocr_confidence": round(avg_conf, 4),
                "confidence": round(avg_conf, 4),
                "raw_ocr_text": merged_text,
                "crop": img[gy1:gy2, gx1:gx2],
                "fallback_ocr_proposal": True,
            }
        )

    proposals.sort(key=lambda d: d["confidence"], reverse=True)
    return proposals[: manager.hyperparameters.max_detections]


async def _refine_with_local_llm(
    crop: np.ndarray,
    raw_ocr_text: str,
    endpoint: str,
    model_name: str,
) -> str:
    """Optionally refine OCR text using a strictly local Ollama/GGUF endpoint (no cloud APIs)."""
    parsed = urlparse(endpoint)
    host = (parsed.hostname or "").lower()
    if host not in {"localhost", "127.0.0.1", "::1"}:
        try:
            ip_obj = ipaddress.ip_address(host)
            if not (ip_obj.is_private or ip_obj.is_loopback):
                return raw_ocr_text
        except ValueError:
            return raw_ocr_text

    ok, buf = cv2.imencode(".jpg", crop)
    if not ok:
        return raw_ocr_text
    b64_crop = base64.b64encode(buf.tobytes()).decode("ascii")

    prompt = (
        f"Read the vehicle license plate text in this image. "
        f"Initial OCR candidate: '{raw_ocr_text}'. "
        f"Reply with ONLY the uppercase alphanumeric plate string, no spaces or punctuation."
    )
    payload = {
        "model": model_name,
        "prompt": prompt,
        "images": [b64_crop],
        "stream": False,
    }
    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            resp = await client.post(f"{endpoint.rstrip('/')}/api/generate", json=payload)
            if resp.status_code == 200:
                candidate = resp.json().get("response", "").strip()
                if candidate:
                    return candidate
    except Exception:
        pass
    return raw_ocr_text


async def infer_and_persist_frame(
    img: np.ndarray,
    manager: ModelManager,
    guardrails_svc: GuardrailService,
    camera_source: str = "web",
    input_type: InputType = "image",
    save_to_db: bool = True,
) -> dict[str, Any]:
    """Run async ONNX+OCR inference, apply guardrails & dedupe, and persist via PostgreSQL SP."""
    started = time.perf_counter()
    await manager.ensure_fresh_config()

    raw_detections = await asyncio.to_thread(_run_onnx_sync, img, manager)

    notes: list[str] = []
    if not raw_detections:
        raw_detections = await asyncio.to_thread(_fallback_ocr_proposals_sync, img, manager)
        if raw_detections:
            notes.append(
                "Used local EasyOCR plate-region proposal fallback (ONNX detector confidence below threshold)."
            )

    rules = manager.guardrails
    hp = manager.hyperparameters
    dedupe_sec = max(rules.block_duplicate_within_sec, hp.dedupe_window_sec)

    items: list[PlateDetectionItem] = []
    saved_count = 0

    for det in raw_detections:
        raw_text = det["raw_ocr_text"]
        if (
            manager.model_config.local_llm_enabled
            and manager.model_config.local_llm_model_name
            and det["crop"].size > 0
        ):
            raw_text = await _refine_with_local_llm(
                det["crop"],
                raw_text,
                manager.model_config.local_llm_endpoint,
                manager.model_config.local_llm_model_name,
            )

        evaluation = guardrails_svc.evaluate_plate(
            raw_text=raw_text,
            confidence=det["confidence"],
            rules=rules,
        )

        is_dup = False
        saved = False
        plate_id: int | None = None
        image_url: str | None = None
        detected_at = None

        if evaluation.accepted:
            if save_to_db:
                is_dup = guardrails_svc.is_memory_duplicate(evaluation.sanitized_plate, dedupe_sec)
                if not is_dup and dedupe_sec > 0:
                    async with AsyncSessionLocal() as session:
                        is_dup = await StoredProcedureRepository.check_recent_duplicate(
                            session, evaluation.sanitized_plate, dedupe_sec
                        )

                if not is_dup:
                    async with AsyncSessionLocal() as session:
                        record = await StoredProcedureRepository.insert_detected_plate(
                            session=session,
                            plate_number=evaluation.sanitized_plate,
                            confidence=det["confidence"],
                            camera_source=camera_source,
                            input_type=input_type,
                            is_flagged=evaluation.is_flagged,
                            guardrail_status=evaluation.guardrail_status,
                        )
                    guardrails_svc.mark_seen(evaluation.sanitized_plate)
                    saved = True
                    saved_count += 1
                    plate_id = record.id
                    detected_at = record.detected_at
                    snap_path = await asyncio.to_thread(
                        _save_plate_snapshot_sync,
                        img,
                        record.id,
                        det["bbox"],
                        evaluation.sanitized_plate,
                        evaluation.is_flagged,
                    )
                    if snap_path is not None:
                        image_url = f"/api/plates/{record.id}/image"
                else:
                    notes.append(f"Duplicate suppressed for {evaluation.sanitized_plate} ({dedupe_sec}s window).")
        else:
            if evaluation.reason:
                notes.append(f"Guardrail blocked '{evaluation.sanitized_plate or raw_text}': {evaluation.reason}")

        items.append(
            PlateDetectionItem(
                plate_number=evaluation.sanitized_plate or "(UNREADABLE)",
                raw_ocr_text=raw_text,
                confidence=det["confidence"],
                detector_confidence=det["detector_confidence"],
                ocr_confidence=det["ocr_confidence"],
                bbox=BoundingBox(**det["bbox"]),
                guardrail_status=evaluation.guardrail_status if not is_dup else "DUPLICATE_SUPPRESSED",
                is_flagged=evaluation.is_flagged,
                is_duplicate=is_dup,
                saved=saved,
                plate_id=plate_id,
                image_url=image_url,
                camera_source=camera_source,
                input_type=input_type,
                detected_at=detected_at,
            )
        )

    latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
    h, w = img.shape[:2]
    return {
        "count": len(items),
        "saved_count": saved_count,
        "latency_ms": latency_ms,
        "frame_width": w,
        "frame_height": h,
        "detections": items,
        "notes": notes,
    }


async def process_video_background(
    video_path: Path,
    job_state: dict[str, Any],
    manager: ModelManager,
    guardrails_svc: GuardrailService,
    camera_source: str = "video-upload",
) -> None:
    """Process an uploaded video file asynchronously in background with dynamic frame_skip."""
    cap: cv2.VideoCapture | None = None
    try:
        cap = await asyncio.to_thread(cv2.VideoCapture, str(video_path))
        if not cap.isOpened():
            raise RuntimeError(f"Failed to open video file {video_path.name}")

        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        job_state["total_frames"] = total_frames
        frame_idx = 0
        seen_plates: set[str] = set()

        while True:
            ret, frame = await asyncio.to_thread(cap.read)
            if not ret:
                break

            await manager.ensure_fresh_config()
            frame_skip = max(1, int(manager.hyperparameters.frame_skip))

            if frame_idx % frame_skip == 0:
                res = await infer_and_persist_frame(
                    img=frame,
                    manager=manager,
                    guardrails_svc=guardrails_svc,
                    camera_source=camera_source,
                    input_type="video",
                    save_to_db=True,
                )
                job_state["processed_frames"] += 1
                job_state["detections_saved"] += res["saved_count"]
                for item in res["detections"]:
                    if item.saved:
                        seen_plates.add(item.plate_number)
                job_state["unique_plates"] = sorted(seen_plates)

            frame_idx += 1
            await asyncio.sleep(0)

        job_state["status"] = "completed"
    except Exception as exc:
        job_state["status"] = "failed"
        job_state["error"] = str(exc)
    finally:
        if cap is not None:
            await asyncio.to_thread(cap.release)
        try:
            video_path.unlink(missing_ok=True)
        except Exception:
            pass
