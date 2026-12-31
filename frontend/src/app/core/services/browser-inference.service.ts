import { Injectable } from '@angular/core';
import {
  DetectImageResponse,
  Guardrails,
  Hyperparameters,
  InputType,
  PlateDetectionItem,
} from '../models/anpr.models';

@Injectable({ providedIn: 'root' })
export class BrowserInferenceService {
  private ortModule: typeof import('onnxruntime-web') | null = null;
  private ortSession: import('onnxruntime-web').InferenceSession | null = null;
  private tesseractWorker: import('tesseract.js').Worker | null = null;

  async detectFromBlob(
    file: Blob | File,
    cameraSource: string,
    inputType: InputType,
    hyperparameters: Hyperparameters,
    guardrails: Guardrails
  ): Promise<DetectImageResponse> {
    const img = await this.loadBitmapFromBlob(file);
    return this.detectFromDrawable(img, img.width, img.height, cameraSource, inputType, hyperparameters, guardrails);
  }

  async detectFromDataUrl(
    dataUrl: string,
    cameraSource: string,
    inputType: InputType,
    hyperparameters: Hyperparameters,
    guardrails: Guardrails
  ): Promise<DetectImageResponse> {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    return this.detectFromBlob(blob, cameraSource, inputType, hyperparameters, guardrails);
  }

  private async ensureOnnx(): Promise<void> {
    if (this.ortSession) return;
    const ort = await import('onnxruntime-web');
    ort.env.wasm.wasmPaths = '/ort/';
    ort.env.wasm.numThreads = 1;
    this.ortModule = ort;
    this.ortSession = await ort.InferenceSession.create('/models/plate_detector.onnx', {
      executionProviders: ['wasm'],
    });
  }

  private async ensureOcr(): Promise<import('tesseract.js').Worker> {
    if (this.tesseractWorker) return this.tesseractWorker;
    const tesseract = await import('tesseract.js');
    const worker = await tesseract.createWorker('eng');
    await worker.setParameters({
      tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
    });
    this.tesseractWorker = worker;
    return worker;
  }

  private async loadBitmapFromBlob(blob: Blob): Promise<ImageBitmap> {
    return await createImageBitmap(blob);
  }

  private async detectFromDrawable(
    source: CanvasImageSource,
    origW: number,
    origH: number,
    cameraSource: string,
    inputType: InputType,
    hp: Hyperparameters,
    rules: Guardrails
  ): Promise<DetectImageResponse> {
    const started = performance.now();
    const notes: string[] = [];
    const detections: PlateDetectionItem[] = [];

    let onnxRan = false;
    try {
      await this.ensureOnnx();
      if (this.ortSession && this.ortModule) {
        onnxRan = true;
        const boxes = await this.runOnnxBoxes(source, origW, origH, hp);
        for (const box of boxes) {
          const ocrRes = await this.readCropOcr(source, origW, origH, box);
          const evalRes = this.evaluateGuardrails(ocrRes.text, (box.conf * 0.4 + ocrRes.conf * 0.6), rules);
          if (evalRes.accepted) {
            detections.push({
              plate_number: evalRes.plate,
              raw_ocr_text: ocrRes.text,
              confidence: Number((box.conf * 0.4 + ocrRes.conf * 0.6).toFixed(4)),
              detector_confidence: Number(box.conf.toFixed(4)),
              ocr_confidence: Number(ocrRes.conf.toFixed(4)),
              bbox: { x1: box.x1, y1: box.y1, x2: box.x2, y2: box.y2 },
              guardrail_status: evalRes.status,
              is_flagged: evalRes.flagged,
              is_duplicate: false,
              saved: false,
              camera_source: cameraSource,
              input_type: inputType,
            });
          } else if (evalRes.reason) {
            notes.push(`Guardrail blocked '${evalRes.plate || ocrRes.text}': ${evalRes.reason}`);
          }
        }
      }
    } catch (err) {
      notes.push(`ONNX Web fallback active: ${err instanceof Error ? err.message : 'WASM init'}`);
    }

    if (detections.length === 0) {
      const fallbackHits = await this.runFullImageOcrFallback(source, origW, origH, hp, rules);
      for (const hit of fallbackHits) {
        detections.push({
          ...hit,
          camera_source: cameraSource,
          input_type: inputType,
        });
      }
      if (detections.length > 0 && onnxRan) {
        notes.push('Used local browser OCR proposal fallback (ONNX detector confidence below threshold).');
      }
    }

    return {
      app_name: 'ai_anpr_system',
      count: detections.length,
      saved_count: 0,
      latency_ms: Number((performance.now() - started).toFixed(2)),
      frame_width: origW,
      frame_height: origH,
      detections,
      notes,
    };
  }

  private async runOnnxBoxes(
    source: CanvasImageSource,
    origW: number,
    origH: number,
    hp: Hyperparameters
  ): Promise<Array<{ x1: number; y1: number; x2: number; y2: number; conf: number }>> {
    if (!this.ortSession || !this.ortModule) return [];
    const target = 640;
    const scale = Math.min(target / origW, target / origH);
    const nw = Math.round(origW * scale);
    const nh = Math.round(origH * scale);
    const padX = (target - nw) / 2;
    const padY = (target - nh) / 2;

    const canvas = document.createElement('canvas');
    canvas.width = target;
    canvas.height = target;
    const ctx = canvas.getContext('2d');
    if (!ctx) return [];
    ctx.fillStyle = '#727272';
    ctx.fillRect(0, 0, target, target);
    ctx.drawImage(source, padX, padY, nw, nh);

    const imgData = ctx.getImageData(0, 0, target, target).data;
    const floatData = new Float32Array(3 * target * target);
    const plane = target * target;
    for (let i = 0; i < plane; i++) {
      floatData[i] = imgData[i * 4] / 255.0;
      floatData[plane + i] = imgData[i * 4 + 1] / 255.0;
      floatData[2 * plane + i] = imgData[i * 4 + 2] / 255.0;
    }

    const inputName = this.ortSession.inputNames[0] || 'images';
    const tensor = new this.ortModule.Tensor('float32', floatData, [1, 3, target, target]);
    const outputs = await this.ortSession.run({ [inputName]: tensor });
    const outTensor = outputs[this.ortSession.outputNames[0]];
    const data = outTensor.data as Float32Array;
    const dims = outTensor.dims; // [1, 5, 8400]
    const numBoxes = dims[2] || 8400;

    const candidates: Array<{ x1: number; y1: number; x2: number; y2: number; conf: number }> = [];
    for (let i = 0; i < numBoxes; i++) {
      const conf = data[4 * numBoxes + i];
      if (conf < hp.conf_threshold) continue;
      const cx = data[0 * numBoxes + i];
      const cy = data[1 * numBoxes + i];
      const bw = data[2 * numBoxes + i];
      const bh = data[3 * numBoxes + i];

      const x1 = Math.max(0, Math.min(origW - 1, Math.round((cx - bw / 2 - padX) / scale)));
      const y1 = Math.max(0, Math.min(origH - 1, Math.round((cy - bh / 2 - padY) / scale)));
      const x2 = Math.max(x1 + 1, Math.min(origW, Math.round((cx + bw / 2 - padX) / scale)));
      const y2 = Math.max(y1 + 1, Math.min(origH, Math.round((cy + bh / 2 - padY) / scale)));
      candidates.push({ x1, y1, x2, y2, conf });
    }

    candidates.sort((a, b) => b.conf - a.conf);
    const picked: typeof candidates = [];
    for (const c of candidates) {
      if (picked.every((p) => this.iou(p, c) < hp.iou_threshold)) {
        picked.push(c);
        if (picked.length >= hp.max_detections) break;
      }
    }
    return picked;
  }

  private iou(
    a: { x1: number; y1: number; x2: number; y2: number },
    b: { x1: number; y1: number; x2: number; y2: number }
  ): number {
    const ix1 = Math.max(a.x1, b.x1);
    const iy1 = Math.max(a.y1, b.y1);
    const ix2 = Math.min(a.x2, b.x2);
    const iy2 = Math.min(a.y2, b.y2);
    const iw = Math.max(0, ix2 - ix1);
    const ih = Math.max(0, iy2 - iy1);
    const inter = iw * ih;
    if (inter === 0) return 0;
    const union = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
    return union > 0 ? inter / union : 0;
  }

  private async readCropOcr(
    source: CanvasImageSource,
    origW: number,
    origH: number,
    box: { x1: number; y1: number; x2: number; y2: number }
  ): Promise<{ text: string; conf: number }> {
    const worker = await this.ensureOcr();
    const cw = Math.max(1, box.x2 - box.x1);
    const ch = Math.max(1, box.y2 - box.y1);
    const scale = cw < 240 ? 240 / cw : 1;

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(40, Math.round(cw * scale));
    canvas.height = Math.max(24, Math.round(ch * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return { text: '', conf: 0 };
    ctx.drawImage(source, box.x1, box.y1, cw, ch, 0, 0, canvas.width, canvas.height);

    const res = await worker.recognize(canvas);
    const raw = (res.data.text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const conf = Math.min(1, Math.max(0, (res.data.confidence || 0) / 100));
    return { text: raw, conf };
  }

  private async runFullImageOcrFallback(
    source: CanvasImageSource,
    origW: number,
    origH: number,
    hp: Hyperparameters,
    rules: Guardrails
  ): Promise<PlateDetectionItem[]> {
    const worker = await this.ensureOcr();
    const maxSide = Math.max(origW, origH);
    const scale = Math.min(1, 1024 / Math.max(1, maxSide));
    const w = Math.max(1, Math.round(origW * scale));
    const h = Math.max(1, Math.round(origH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return [];
    ctx.drawImage(source, 0, 0, w, h);

    const res = await worker.recognize(canvas);
    const lines = (res.data.text || '')
      .split(/\r?\n/)
      .map((l) => l.toUpperCase().replace(/[^A-Z0-9]/g, ''))
      .filter((l) => l.length >= 2 && l !== 'IND' && l !== 'INDIA');

    const candidates = new Set<string>();
    for (const line of lines) {
      if (/\d/.test(line) && line.length >= rules.min_plate_length && line.length <= rules.max_plate_length) {
        candidates.add(line);
      }
    }
    if (lines.length >= 2) {
      for (let i = 0; i < lines.length - 1; i++) {
        const pair = lines[i] + lines[i + 1];
        if (/\d/.test(pair) && pair.length >= rules.min_plate_length && pair.length <= rules.max_plate_length) {
          candidates.add(pair);
        }
      }
    }
    const mergedAll = lines.join('');
    if (
      candidates.size === 0 &&
      /\d/.test(mergedAll) &&
      mergedAll.length >= rules.min_plate_length &&
      mergedAll.length <= rules.max_plate_length
    ) {
      candidates.add(mergedAll);
    }

    const baseConf = Math.max(0.4, Math.min(0.95, (res.data.confidence || 65) / 100));
    const items: PlateDetectionItem[] = [];
    for (const plate of candidates) {
      const evalRes = this.evaluateGuardrails(plate, baseConf, rules);
      if (!evalRes.accepted) continue;
      items.push({
        plate_number: evalRes.plate,
        raw_ocr_text: plate,
        confidence: Number(baseConf.toFixed(4)),
        detector_confidence: Number((baseConf * 0.85).toFixed(4)),
        ocr_confidence: Number(baseConf.toFixed(4)),
        bbox: {
          x1: Math.round(origW * 0.15),
          y1: Math.round(origH * 0.3),
          x2: Math.round(origW * 0.85),
          y2: Math.round(origH * 0.7),
        },
        guardrail_status: evalRes.status,
        is_flagged: evalRes.flagged,
        is_duplicate: false,
        saved: false,
        camera_source: 'cloud-browser',
        input_type: 'image',
      });
      if (items.length >= hp.max_detections) break;
    }
    return items;
  }

  private evaluateGuardrails(
    raw: string,
    confidence: number,
    rules: Guardrails
  ): { plate: string; accepted: boolean; flagged: boolean; status: string; reason?: string } {
    const plate = (raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!plate) {
      return { plate: '', accepted: false, flagged: true, status: 'REJECTED_EMPTY', reason: 'Empty OCR' };
    }
    if (plate.length < rules.min_plate_length || plate.length > rules.max_plate_length) {
      return {
        plate,
        accepted: false,
        flagged: true,
        status: 'REJECTED_LENGTH',
        reason: `Length ${plate.length} outside [${rules.min_plate_length}, ${rules.max_plate_length}]`,
      };
    }
    let rx = /^[A-Z0-9]+$/;
    try {
      rx = new RegExp(rules.allowed_regex);
    } catch {
      rx = /^[A-Z0-9]+$/;
    }
    if (!rx.test(plate)) {
      return { plate, accepted: false, flagged: true, status: 'REJECTED_REGEX', reason: 'Regex mismatch' };
    }

    let flagged = false;
    let status = 'PASSED';
    if (rules.indian_plate_strict_mode) {
      const okIndian =
        /^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{4}$/.test(plate) ||
        /^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$/.test(plate);
      if (!okIndian) {
        flagged = true;
        status = 'FLAGGED_FORMAT';
      }
    }
    if (confidence < rules.auto_flag_low_conf_below) {
      flagged = true;
      status = status === 'PASSED' ? 'FLAGGED_LOW_CONF' : `${status}_LOW_CONF`;
    }
    return { plate, accepted: true, flagged, status };
  }
}
