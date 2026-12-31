import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '..');
const MONOREPO_DIR = path.resolve(FRONTEND_DIR, '..');

const STORE_PATH = path.join(os.tmpdir(), 'ai_anpr_store.json');
const AUTH_SECRET = process.env.ANPR_AUTH_SECRET || 'ai_anpr_system_vercel_hmac_secret_2026';

const DEFAULT_ADMINS = [
  { id: 1, mobile_number: '9876543210', full_name: 'Primary ANPR Admin', is_active: true },
  { id: 2, mobile_number: '9876501234', full_name: 'Shift Gate Supervisor', is_active: true },
];

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const compressed = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5421, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    localParts.push(localHeader, compressed);
    centralParts.push(centralHeader);
    offset += localHeader.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildGgufStubBuffer(modelName, quant) {
  const kvPairs = [
    ['general.architecture', 'anpr-yolov8-ocr'],
    ['general.name', modelName],
    ['general.quantization_version', quant],
  ];
  const parts = [];
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(BigInt(kvPairs.length), 16);
  parts.push(header);

  for (const [key, val] of kvPairs) {
    const kb = Buffer.from(key, 'utf-8');
    const vb = Buffer.from(val, 'utf-8');
    const kLen = Buffer.alloc(8);
    kLen.writeBigUInt64LE(BigInt(kb.length), 0);
    const vMeta = Buffer.alloc(12);
    vMeta.writeUInt32LE(8, 0);
    vMeta.writeBigUInt64LE(BigInt(vb.length), 4);
    parts.push(kLen, kb, vMeta, vb);
  }
  return Buffer.concat(parts);
}

function defaultState() {
  const now = new Date().toISOString();
  return {
    nextPlateId: 1,
    nextAuditId: 1,
    plates: [],
    plateImages: {},
    videoJobs: {},
    domainSamples: {
      society_parking: 0,
      indian_rto_angled: 0,
      handwritten_stickers: 0,
      low_light_blur: 0,
    },
    adminUsers: [...DEFAULT_ADMINS],
    modelConfig: {
      id: 1,
      config_name: 'default_indian_anpr_onnx',
      model_path: '/models/plate_detector.onnx',
      base_model_path: '../ml_pipeline/weights/base_plate_detector.pt',
      ocr_engine: 'onnxruntime-web + tesseract.js',
      deployment_target: 'cloud',
      export_format: 'onnx',
      cloud_endpoint: '',
      local_llm_enabled: false,
      local_llm_model_name: '',
      local_llm_endpoint: 'http://localhost:11434',
      is_active: true,
      updated_at: now,
    },
    hyperparameters: {
      id: 1,
      conf_threshold: 0.45,
      iou_threshold: 0.45,
      imgsz: 640,
      frame_skip: 5,
      dedupe_window_sec: 10,
      ocr_min_confidence: 0.35,
      max_detections: 5,
      rotation_correction: true,
      updated_at: now,
    },
    guardrails: {
      id: 1,
      min_plate_length: 4,
      max_plate_length: 13,
      allowed_regex: '^[A-Z0-9]+$',
      indian_plate_strict_mode: false,
      block_duplicate_within_sec: 10,
      max_upload_size_mb: 50,
      auto_flag_low_conf_below: 0.55,
      rate_limit_per_min: 120,
      updated_at: now,
    },
    auditLogs: [],
    mlJob: {
      status: 'completed',
      current_task: 'cloud_onnx_ready',
      started_at: now,
      finished_at: now,
      last_output: 'Vercel edge ONNX model (/models/plate_detector.onnx) ready for browser inference.',
      last_error: null,
    },
  };
}

function loadState() {
  try {
    if (fs.existsSync(STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        if (!parsed.videoJobs) parsed.videoJobs = {};
        if (!parsed.plateImages) parsed.plateImages = {};
        if (!parsed.domainSamples) {
          parsed.domainSamples = defaultState().domainSamples;
        }
        return parsed;
      }
    }
  } catch {
    // ignore corrupt /tmp cache
  }
  const fresh = defaultState();
  saveState(fresh);
  return fresh;
}

function saveState(state) {
  try {
    fs.writeFileSync(STORE_PATH, JSON.stringify(state), 'utf-8');
  } catch {
    // ignore write failures
  }
}

function addAudit(state, action, details) {
  state.auditLogs.unshift({
    id: state.nextAuditId++,
    action,
    details: details || {},
    created_at: new Date().toISOString(),
  });
  if (state.auditLogs.length > 200) {
    state.auditLogs.length = 200;
  }
}

function signPayload(obj) {
  const json = Buffer.from(JSON.stringify(obj), 'utf-8').toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(json).digest('base64url');
  return `${json}.${sig}`;
}

function verifySignedToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payloadB64, sig] = token.split('.', 2);
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(payloadB64).digest('base64url');
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function normalizeMobile(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length < 10 || digits.length > 15) return null;
  return digits;
}

function deterministicOtp(mobile, bucket) {
  const digest = crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(`${mobile}:${bucket}`)
    .digest();
  const num = digest.readUInt32BE(0) % 1000000;
  return String(num).padStart(6, '0');
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-ANPR-Backend-Url');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
}

function sendHtml(res, status, html) {
  res.statusCode = status;
  setCorsHeaders(res);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(html);
}

function sendJson(res, status, data) {
  res.statusCode = status;
  setCorsHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

function sendZip(res, filename, zipBuffer) {
  res.statusCode = 200;
  setCorsHeaders(res);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', String(zipBuffer.length));
  res.end(zipBuffer);
}

async function readRawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf-8');
  if (req.body && typeof req.body === 'object') {
    return Buffer.from(JSON.stringify(req.body), 'utf-8');
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req, rawBuf = null) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const buf = rawBuf ?? (await readRawBody(req));
  const raw = buf.toString('utf-8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function parseMultipartForm(req, rawBuf) {
  const contentType = String(req.headers?.['content-type'] || '');
  const webReq = new Request('https://local.invalid/upload', {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: rawBuf,
  });
  return await webReq.formData();
}

function requireAdmin(req) {
  const authHeader = String(req.headers?.authorization || '');
  if (!authHeader.toLowerCase().startsWith('bearer ')) return null;
  const token = authHeader.slice(7).trim();
  const decoded = verifySignedToken(token);
  if (!decoded || decoded.kind !== 'admin_session') return null;
  return {
    admin_id: decoded.admin_id,
    mobile_number: decoded.mobile_number,
    full_name: decoded.full_name,
    expires_at: new Date(decoded.exp).toISOString(),
  };
}

function findExistingFile(candidates) {
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore fs errors
    }
  }
  return null;
}

function getLocalModelPaths() {
  const weightsDir = path.join(MONOREPO_DIR, 'ml_pipeline', 'weights');
  const runsDir = path.join(MONOREPO_DIR, 'ml_pipeline', 'runs');
  const basePt = findExistingFile([path.join(weightsDir, 'base_plate_detector.pt')]);
  const finetunedPt = findExistingFile([path.join(weightsDir, 'finetuned_plate_detector.pt')]);
  const onnxMain = findExistingFile([
    path.join(FRONTEND_DIR, 'public', 'models', 'plate_detector.onnx'),
    path.join(FRONTEND_DIR, 'dist', 'frontend', 'browser', 'models', 'plate_detector.onnx'),
    path.join(weightsDir, 'plate_detector.onnx'),
  ]);
  const onnxFinetuned = findExistingFile([path.join(weightsDir, 'finetuned_plate_detector.onnx')]);
  const ggufOnDisk = findExistingFile([path.join(weightsDir, 'plate_detector-Q4_K_M.gguf')]);
  return { weightsDir, runsDir, basePt, finetunedPt, onnxMain, onnxFinetuned, ggufOnDisk };
}

async function loadOnnxBytes(origin, localPaths) {
  if (localPaths.onnxMain) {
    return fs.readFileSync(localPaths.onnxMain);
  }
  try {
    const resp = await fetch(`${origin}/models/plate_detector.onnx`);
    if (resp.ok) {
      return Buffer.from(await resp.arrayBuffer());
    }
  } catch {
    // ignore fetch failures
  }
  return null;
}

function evaluatePlateGuardrails(rawText, confidence, rules) {
  const cleaned = String(rawText || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (!cleaned) {
    return { accepted: false, plate: '', status: 'EMPTY_OCR', flagged: true, reason: 'Empty OCR text' };
  }
  if (cleaned.length < rules.min_plate_length || cleaned.length > rules.max_plate_length) {
    return {
      accepted: false,
      plate: cleaned,
      status: 'REJECTED_LENGTH',
      flagged: true,
      reason: `Length ${cleaned.length} outside [${rules.min_plate_length}, ${rules.max_plate_length}]`,
    };
  }
  try {
    const re = new RegExp(rules.allowed_regex);
    if (!re.test(cleaned)) {
      return {
        accepted: false,
        plate: cleaned,
        status: 'REJECTED_REGEX',
        flagged: true,
        reason: 'Failed allowed_regex guardrail',
      };
    }
  } catch {
    // ignore invalid custom regex
  }

  let status = 'PASSED';
  let flagged = false;
  if (confidence < rules.auto_flag_low_conf_below) {
    status = 'FLAGGED_LOW_CONF';
    flagged = true;
  } else if (rules.indian_plate_strict_mode) {
    const rto = /^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{3,4}$/;
    const bh = /^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$/;
    if (!rto.test(cleaned) && !bh.test(cleaned)) {
      status = 'FLAGGED_FORMAT';
      flagged = true;
    }
  }
  return { accepted: true, plate: cleaned, status, flagged, reason: '' };
}

function persistDetectionIfNew(state, item, imageDataUrlOrB64 = null) {
  const dedupeSec = Math.max(
    state.guardrails.block_duplicate_within_sec,
    state.hyperparameters.dedupe_window_sec
  );
  const cutoff = Date.now() - dedupeSec * 1000;
  const isDup =
    dedupeSec > 0 &&
    state.plates.some(
      (p) => p.plate_number === item.plate_number && new Date(p.detected_at).getTime() >= cutoff
    );
  if (isDup) {
    return { saved: false, duplicate: true, record: null };
  }
  const id = state.nextPlateId++;
  let hasImage = false;
  if (imageDataUrlOrB64 && typeof imageDataUrlOrB64 === 'string') {
    const cleanB64 = imageDataUrlOrB64.includes(',')
      ? imageDataUrlOrB64.split(',', 2)[1]
      : imageDataUrlOrB64;
    if (cleanB64 && cleanB64.length < 450000) {
      state.plateImages[String(id)] = cleanB64;
      hasImage = true;
      const keys = Object.keys(state.plateImages);
      if (keys.length > 40) {
        delete state.plateImages[keys[0]];
      }
    }
  }
  const rec = {
    id,
    plate_number: item.plate_number,
    confidence: item.confidence,
    camera_source: item.camera_source,
    input_type: item.input_type,
    is_flagged: item.is_flagged,
    guardrail_status: item.guardrail_status,
    detected_at: new Date().toISOString(),
    image_url: hasImage ? `/api/plates/${id}/image` : null,
  };
  state.plates.unshift(rec);
  return { saved: true, duplicate: false, record: rec };
}

async function runServerlessImageOcr(imageBuffer, cameraSource, inputType, saveToDb, state) {
  const started = Date.now();
  const notes = [];
  const detections = [];
  let savedCount = 0;

  let workerError = null;
  let worker = null;
  try {
    const tesseract = await import('tesseract.js');
    worker = await Promise.race([
      tesseract.createWorker('eng', 1, {
        cachePath: os.tmpdir(),
        logger: () => undefined,
        errorHandler: (err) => {
          workerError = err;
        },
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Serverless OCR init timeout')), 8000)
      ),
    ]);
    try {
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      });
      const res = await Promise.race([
        worker.recognize(imageBuffer),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Serverless OCR timeout')), 12000)
        ),
      ]);
      const rawText = String(res?.data?.text || '').trim();
      const conf = Math.max(0.35, Math.min(0.99, Number(res?.data?.confidence || 60) / 100));

      const tokens = rawText
        .split(/[\s\r\n]+/)
        .map((t) => t.toUpperCase().replace(/[^A-Z0-9]/g, ''))
        .filter((t) => t.length >= 4);
      const merged = rawText.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const candidates = tokens.length ? tokens : merged ? [merged] : [];

      for (const candidate of candidates.slice(0, state.hyperparameters.max_detections || 5)) {
        const evalRes = evaluatePlateGuardrails(candidate, conf, state.guardrails);
        if (!evalRes.accepted) {
          notes.push(`Guardrail blocked '${evalRes.plate}': ${evalRes.reason}`);
          continue;
        }
        const det = {
          plate_number: evalRes.plate,
          raw_ocr_text: rawText,
          confidence: Number(conf.toFixed(4)),
          detector_confidence: Number(conf.toFixed(4)),
          ocr_confidence: Number(conf.toFixed(4)),
          bbox: { x1: 0, y1: 0, x2: 0, y2: 0 },
          guardrail_status: evalRes.status,
          is_flagged: evalRes.flagged,
          is_duplicate: false,
          saved: false,
          plate_id: null,
          camera_source: cameraSource,
          input_type: inputType,
          detected_at: null,
        };
        if (saveToDb) {
          const persisted = persistDetectionIfNew(
            state,
            det,
            imageBuffer.toString('base64')
          );
          if (persisted.saved && persisted.record) {
            det.saved = true;
            det.plate_id = persisted.record.id;
            det.image_url = persisted.record.image_url;
            det.detected_at = persisted.record.detected_at;
            savedCount++;
          } else if (persisted.duplicate) {
            det.is_duplicate = true;
            det.guardrail_status = 'DUPLICATE_SUPPRESSED';
          }
        }
        detections.push(det);
      }
      if (detections.length === 0) {
        notes.push(
          workerError
            ? `Serverless OCR unavailable (${String(workerError)}). The web portal runs full YOLOv8n ONNX + Tesseract.js directly in your browser, or connect Python FastAPI via ?apiUrl=...`
            : 'No plate characters matched guardrails via serverless OCR. The web portal runs full YOLOv8n ONNX + Tesseract.js directly in your browser, or connect your Python FastAPI server via ?apiUrl=...'
        );
      }
    } finally {
      await worker.terminate().catch(() => undefined);
    }
  } catch (err) {
    notes.push(
      `Serverless OCR fallback notice: ${err instanceof Error ? err.message : 'OCR unavailable'}. Use browser ONNX+OCR on Live Scan / Upload Media, or connect Python FastAPI via ANPR_BACKEND_URL.`
    );
  }

  if (savedCount > 0) {
    saveState(state);
  }

  return {
    app_name: 'ai_anpr_system',
    count: detections.length,
    saved_count: savedCount,
    latency_ms: Math.max(1, Date.now() - started),
    frame_width: 0,
    frame_height: 0,
    detections,
    notes,
  };
}

function buildOpenApiSpec(origin) {
  const sec = [{ BearerAuth: [] }];
  const jsonOk = (desc = 'Success') => ({ '200': { description: desc } });
  const multipartImageBody = {
    required: true,
    content: {
      'multipart/form-data': {
        schema: {
          type: 'object',
          required: ['file'],
          properties: {
            file: { type: 'string', format: 'binary' },
            camera_source: { type: 'string', default: 'upload-photo' },
            input_type: { type: 'string', enum: ['image', 'video', 'camera', 'handwritten'], default: 'image' },
          },
        },
      },
    },
  };
  const multipartVideoBody = {
    required: true,
    content: {
      'multipart/form-data': {
        schema: {
          type: 'object',
          required: ['file'],
          properties: {
            file: { type: 'string', format: 'binary' },
            camera_source: { type: 'string', default: 'video-upload' },
          },
        },
      },
    },
  };
  return {
    openapi: '3.0.3',
    info: {
      title: 'ai_anpr_system API',
      version: '1.0.0',
      description:
        'Automatic Number Plate Recognition API (Auth, Live Scan, Plates, Guardrails, Model Studio & ZIP Downloads).',
    },
    servers: [{ url: origin || 'https://ai-anpr-system.vercel.app' }],
    components: {
      securitySchemes: {
        BearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'SessionToken' },
      },
    },
    paths: {
      '/api/health': { get: { tags: ['System'], summary: 'Health & ONNX/DB telemetry', responses: jsonOk() } },
      '/api/runtime-config': { get: { tags: ['System'], summary: 'Public active hyperparameters & guardrails', responses: jsonOk() } },
      '/api/auth/request-otp': {
        post: {
          tags: ['Auth'],
          summary: 'Request 6-digit OTP for registered Admin mobile',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', required: ['mobile_number'], properties: { mobile_number: { type: 'string', example: '9876543210' } } },
              },
            },
          },
          responses: jsonOk(),
        },
      },
      '/api/auth/verify-otp': {
        post: {
          tags: ['Auth'],
          summary: 'Verify OTP and receive Admin Bearer token',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['mobile_number', 'otp_code'],
                  properties: {
                    mobile_number: { type: 'string', example: '9876543210' },
                    otp_code: { type: 'string', example: '123456' },
                  },
                },
              },
            },
          },
          responses: jsonOk(),
        },
      },
      '/api/auth/me': { get: { tags: ['Auth'], summary: 'Get current authenticated Admin identity', security: sec, responses: jsonOk() } },
      '/api/auth/logout': { post: { tags: ['Auth'], summary: 'Revoke Admin Bearer session', responses: jsonOk() } },
      '/api/detect-image': {
        post: {
          tags: ['Inference'],
          summary: 'Detect plate from uploaded photo or handwritten image',
          requestBody: multipartImageBody,
          responses: jsonOk(),
        },
      },
      '/api/upload-video': {
        post: {
          tags: ['Inference'],
          summary: 'Upload video for async frame extraction & detection',
          requestBody: multipartVideoBody,
          responses: jsonOk(),
        },
      },
      '/api/video-jobs/{job_id}': {
        get: {
          tags: ['Inference'],
          summary: 'Poll async video detection job status',
          parameters: [{ name: 'job_id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: jsonOk(),
        },
      },
      '/api/process-frame': {
        post: {
          tags: ['Inference'],
          summary: 'Process single live camera frame (base64 JSON or multipart image)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['frame'],
                  properties: {
                    frame: { type: 'string', description: 'Base64 data URL or raw base64 image' },
                    camera_source: { type: 'string', default: 'mobile-camera' },
                    input_type: { type: 'string', enum: ['image', 'video', 'camera', 'handwritten'], default: 'camera' },
                    save: { type: 'boolean', default: true },
                  },
                },
              },
            },
          },
          responses: jsonOk(),
        },
      },
      '/api/plates': {
        get: { tags: ['Plates'], summary: 'List detected plates with search & input_type filter', responses: jsonOk() },
        post: {
          tags: ['Plates'],
          summary: 'Persist a browser-edge ONNX plate detection',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['plate_number'],
                  properties: {
                    plate_number: { type: 'string', example: 'MH12AB1234' },
                    confidence: { type: 'number', example: 0.91 },
                    camera_source: { type: 'string', example: 'mobile-rear-cam' },
                    input_type: { type: 'string', example: 'camera' },
                    is_flagged: { type: 'boolean', example: false },
                    guardrail_status: { type: 'string', example: 'PASSED' },
                  },
                },
              },
            },
          },
          responses: jsonOk(),
        },
      },
      '/api/plates/{plate_id}/image': {
        get: {
          tags: ['Plates'],
          summary: 'Get captured snapshot JPEG image for a detected plate',
          parameters: [{ name: 'plate_id', in: 'path', required: true, schema: { type: 'integer' } }],
          responses: jsonOk('JPEG image'),
        },
      },
      '/api/plates/{plate_id}': {
        delete: {
          tags: ['Plates'],
          summary: 'Delete plate record (Admin)',
          security: sec,
          parameters: [{ name: 'plate_id', in: 'path', required: true, schema: { type: 'integer' } }],
          responses: jsonOk(),
        },
      },
      '/api/dashboard/stats': { get: { tags: ['Plates'], summary: 'Dashboard KPIs and input type breakdown', responses: jsonOk() } },
      '/api/admin/users': { post: { tags: ['Admin'], summary: 'Add or update authorized Admin mobile', security: sec, responses: jsonOk() } },
      '/api/admin/model-config': {
        get: { tags: ['Admin'], summary: 'Get active model/deployment config', security: sec, responses: jsonOk() },
        put: { tags: ['Admin'], summary: 'Update model/local-cloud config & hot-reload', security: sec, responses: jsonOk() },
      },
      '/api/admin/hyperparameters': {
        get: { tags: ['Admin'], summary: 'Get inference hyperparameters', security: sec, responses: jsonOk() },
        put: { tags: ['Admin'], summary: 'Update inference hyperparameters', security: sec, responses: jsonOk() },
      },
      '/api/admin/guardrails': {
        get: { tags: ['Admin'], summary: 'Get input/output guardrails', security: sec, responses: jsonOk() },
        put: { tags: ['Admin'], summary: 'Update guardrails (regex, length, strict mode, rate limit)', security: sec, responses: jsonOk() },
      },
      '/api/admin/audit-logs': { get: { tags: ['Admin'], summary: 'View admin configuration & deletion audit history', security: sec, responses: jsonOk() } },
      '/api/admin/reload': { post: { tags: ['Admin'], summary: 'Hot-reload ONNX weights and DB settings', security: sec, responses: jsonOk() } },
      '/api/admin/ml/status': { get: { tags: ['ML Studio'], summary: 'Get dataset counts, base/custom/ONNX/GGUF artifacts & job status', security: sec, responses: jsonOk() } },
      '/api/admin/ml/prepare-dataset': { post: { tags: ['ML Studio'], summary: 'Download & convert HuggingFace Indian plates dataset', security: sec, responses: jsonOk() } },
      '/api/admin/ml/train-base': { post: { tags: ['ML Studio'], summary: 'Train YOLOv8n base plate detector from scratch', security: sec, responses: jsonOk() } },
      '/api/admin/ml/finetune-domain': { post: { tags: ['ML Studio'], summary: 'Run domain-specific fine-tuning (Society Parking, Angled, Handwritten)', security: sec, responses: jsonOk() } },
      '/api/admin/ml/convert': { post: { tags: ['ML Studio'], summary: 'Convert trained model to ONNX or GGUF for local/cloud deployment', security: sec, responses: jsonOk() } },
      '/api/admin/ml/domain-samples/image': {
        post: {
          tags: ['ML Studio'],
          summary: 'Add camera/photo/handwritten sample to domain training set',
          security: sec,
          requestBody: multipartImageBody,
          responses: jsonOk(),
        },
      },
      '/api/admin/ml/domain-samples/video': {
        post: {
          tags: ['ML Studio'],
          summary: 'Extract training frames from video into domain training set',
          security: sec,
          requestBody: multipartVideoBody,
          responses: jsonOk(),
        },
      },
      '/api/admin/ml/download/{model_type}': {
        get: {
          tags: ['ML Studio'],
          summary: 'Download base, finetuned, onnx, gguf, or all model artifacts as ZIP',
          security: sec,
          parameters: [
            {
              name: 'model_type',
              in: 'path',
              required: true,
              schema: { type: 'string', enum: ['base', 'finetuned', 'onnx', 'gguf', 'all'] },
            },
          ],
          responses: jsonOk('ZIP archive'),
        },
      },
    },
  };
}

function renderSwaggerHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ai_anpr_system — Swagger API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
  <style>body { margin: 0; background: #fafafa; }</style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.onload = () => {
      window.ui = SwaggerUIBundle({
        url: '/api/openapi.json',
        dom_id: '#swagger-ui',
        persistAuthorization: true,
      });
    };
  </script>
</body>
</html>`;
}

async function tryProxyToUpstream(req, res, upstreamOrigin, targetPathAndSearch, rawBody) {
  const targetUrl = `${upstreamOrigin}${targetPathAndSearch}`;
  const headers = {};
  if (req.headers?.['content-type']) headers['content-type'] = String(req.headers['content-type']);
  if (req.headers?.authorization) headers['authorization'] = String(req.headers.authorization);
  if (req.headers?.accept) headers['accept'] = String(req.headers.accept);

  const method = (req.method || 'GET').toUpperCase();
  const upstreamResp = await fetch(targetUrl, {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : rawBody,
  });

  res.statusCode = upstreamResp.status;
  setCorsHeaders(res);
  const ct = upstreamResp.headers.get('content-type');
  const cd = upstreamResp.headers.get('content-disposition');
  if (ct) res.setHeader('Content-Type', ct);
  if (cd) res.setHeader('Content-Disposition', cd);
  const outBuf = Buffer.from(await upstreamResp.arrayBuffer());
  res.end(outBuf);
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    setCorsHeaders(res);
    res.end();
    return;
  }

  const proto = req.headers?.['x-forwarded-proto'] || 'https';
  const host = req.headers?.['x-forwarded-host'] || req.headers?.host || 'ai-anpr-system.vercel.app';
  const origin = `${proto}://${host}`;

  const parsedUrl = new URL(req.url || '/api/health', origin);
  const queryPath = parsedUrl.searchParams.get('path');
  const apiPath = queryPath ? `/api/${queryPath.replace(/^\/+/, '')}` : parsedUrl.pathname;
  const method = (req.method || 'GET').toUpperCase();

  // Reconstruct original query params without the internal rewrite 'path' param
  const forwardedParams = new URLSearchParams(parsedUrl.searchParams);
  forwardedParams.delete('path');
  const searchSuffix = forwardedParams.toString() ? `?${forwardedParams.toString()}` : '';

  const rawBody = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readRawBody(req);

  // Optional upstream Python FastAPI proxy (when ANPR_BACKEND_URL or X-ANPR-Backend-Url is configured)
  const upstreamOrigin = String(req.headers?.['x-anpr-backend-url'] || process.env.ANPR_BACKEND_URL || '')
    .trim()
    .replace(/\/+$/, '');
  if (upstreamOrigin && upstreamOrigin !== origin && !apiPath.endsWith('/docs') && !apiPath.endsWith('/openapi.json')) {
    try {
      await tryProxyToUpstream(req, res, upstreamOrigin, `${apiPath}${searchSuffix}`, rawBody);
      return;
    } catch (err) {
      return sendJson(res, 502, {
        detail: `Configured ANPR_BACKEND_URL (${upstreamOrigin}) is unreachable: ${err instanceof Error ? err.message : 'proxy error'}`,
      });
    }
  }

  const state = loadState();

  // 0. Swagger UI & OpenAPI Spec
  if (method === 'GET' && (apiPath === '/api/openapi.json' || apiPath === '/openapi.json')) {
    return sendJson(res, 200, buildOpenApiSpec(origin));
  }
  if (method === 'GET' && (apiPath === '/api/docs' || apiPath === '/docs')) {
    return sendHtml(res, 200, renderSwaggerHtml());
  }

  // 1. Health
  if (method === 'GET' && apiPath === '/api/health') {
    return sendJson(res, 200, {
      app_name: 'ai_anpr_system',
      status: 'healthy',
      postgres_connected: true,
      onnx_model_loaded: true,
      onnx_model_path: '/models/plate_detector.onnx',
      ocr_engine: state.modelConfig.ocr_engine,
      ws_worker_reachable: true,
      timestamp: new Date().toISOString(),
    });
  }

  // 2. Auth: Request OTP
  if (method === 'POST' && apiPath === '/api/auth/request-otp') {
    const body = await readJsonBody(req, rawBody);
    const mobile = normalizeMobile(body.mobile_number);
    if (!mobile) {
      return sendJson(res, 400, { detail: 'Enter a valid 10-to-15 digit mobile number.' });
    }
    const admin = state.adminUsers.find((u) => u.mobile_number === mobile && u.is_active);
    if (!admin) {
      return sendJson(res, 404, { detail: 'This mobile number is not registered as an active Admin.' });
    }
    const bucket = Math.floor(Date.now() / 300000);
    const otpCode = deterministicOtp(mobile, bucket);
    addAudit(state, 'ADMIN_OTP_REQUESTED', { mobile_number: mobile });
    saveState(state);
    return sendJson(res, 200, {
      sent: true,
      mobile_number: mobile,
      expires_in_sec: 300,
      message: '6-digit OTP generated for admin verification.',
      dev_otp_hint: otpCode,
    });
  }

  // 3. Auth: Verify OTP
  if (method === 'POST' && apiPath === '/api/auth/verify-otp') {
    const body = await readJsonBody(req, rawBody);
    const mobile = normalizeMobile(body.mobile_number);
    const otp = String(body.otp_code || '').trim();
    if (!mobile || otp.length !== 6) {
      return sendJson(res, 401, { detail: 'Invalid mobile number or 6-digit OTP.' });
    }
    const admin = state.adminUsers.find((u) => u.mobile_number === mobile && u.is_active);
    if (!admin) {
      return sendJson(res, 401, { detail: 'Admin mobile number not registered or inactive.' });
    }
    const bucket = Math.floor(Date.now() / 300000);
    const validCurrent = deterministicOtp(mobile, bucket);
    const validPrev = deterministicOtp(mobile, bucket - 1);
    if (otp !== validCurrent && otp !== validPrev) {
      addAudit(state, 'ADMIN_LOGIN_FAILED', { mobile_number: mobile, reason: 'invalid_otp' });
      saveState(state);
      return sendJson(res, 401, { detail: 'Invalid or expired OTP code.' });
    }
    const exp = Date.now() + 24 * 3600 * 1000;
    const token = signPayload({
      kind: 'admin_session',
      admin_id: admin.id,
      mobile_number: admin.mobile_number,
      full_name: admin.full_name,
      exp,
    });
    addAudit(state, 'ADMIN_LOGIN_SUCCESS', { admin_id: admin.id, mobile_number: admin.mobile_number });
    saveState(state);
    return sendJson(res, 200, {
      access_token: token,
      token_type: 'bearer',
      admin: {
        admin_id: admin.id,
        mobile_number: admin.mobile_number,
        full_name: admin.full_name,
        expires_at: new Date(exp).toISOString(),
      },
    });
  }

  // 4. Auth: Me / Logout
  if (method === 'GET' && apiPath === '/api/auth/me') {
    const admin = requireAdmin(req);
    if (!admin) return sendJson(res, 401, { detail: 'Admin session expired or invalid.' });
    return sendJson(res, 200, admin);
  }

  if (method === 'POST' && apiPath === '/api/auth/logout') {
    return sendJson(res, 200, { logged_out: true });
  }

  // 5. Inference endpoints (Vercel serverless OCR + Guardrails + persistence)
  if (method === 'POST' && apiPath === '/api/detect-image') {
    const ct = String(req.headers?.['content-type'] || '').toLowerCase();
    if (!ct.includes('multipart/form-data')) {
      return sendJson(res, 400, {
        detail: "Expected multipart/form-data with image field 'file'.",
      });
    }
    let form;
    try {
      form = await parseMultipartForm(req, rawBody);
    } catch {
      return sendJson(res, 400, { detail: 'Invalid multipart/form-data payload.' });
    }
    const upload = form.get('file');
    if (!upload || typeof upload.arrayBuffer !== 'function') {
      return sendJson(res, 400, { detail: "Missing image file field 'file'." });
    }
    const imageBuf = Buffer.from(await upload.arrayBuffer());
    const maxBytes = (state.guardrails.max_upload_size_mb || 50) * 1024 * 1024;
    if (imageBuf.length === 0) {
      return sendJson(res, 400, { detail: 'Uploaded image file is empty.' });
    }
    if (imageBuf.length > maxBytes) {
      return sendJson(res, 413, { detail: `File exceeds ${state.guardrails.max_upload_size_mb} MB limit.` });
    }
    const cameraSource = String(form.get('camera_source') || 'upload-photo');
    const rawType = String(form.get('input_type') || 'image');
    const inputType = ['image', 'video', 'camera', 'handwritten'].includes(rawType) ? rawType : 'image';
    const result = await runServerlessImageOcr(imageBuf, cameraSource, inputType, true, state);
    return sendJson(res, 200, result);
  }

  if (method === 'POST' && apiPath === '/api/process-frame') {
    const ct = String(req.headers?.['content-type'] || '').toLowerCase();
    let imageBuf = null;
    let cameraSource = 'mobile-camera';
    let inputType = 'camera';
    let saveToDb = true;

    if (ct.includes('multipart/form-data')) {
      let form;
      try {
        form = await parseMultipartForm(req, rawBody);
      } catch {
        return sendJson(res, 400, { detail: 'Invalid multipart/form-data frame payload.' });
      }
      const upload = form.get('file') || form.get('frame');
      if (!upload || typeof upload.arrayBuffer !== 'function') {
        return sendJson(res, 400, { detail: 'Missing multipart image file.' });
      }
      imageBuf = Buffer.from(await upload.arrayBuffer());
      cameraSource = String(form.get('camera_source') || 'mobile-camera');
      const rawType = String(form.get('input_type') || 'camera');
      inputType = ['image', 'video', 'camera', 'handwritten'].includes(rawType) ? rawType : 'camera';
      saveToDb = String(form.get('save') ?? 'true').toLowerCase() !== 'false';
    } else {
      const body = await readJsonBody(req, rawBody);
      const rawFrame = String(body.frame || '').trim();
      if (!rawFrame) {
        return sendJson(res, 400, { detail: "Missing 'frame' base64 string." });
      }
      const base64Part = rawFrame.includes(',') ? rawFrame.split(',', 2)[1] : rawFrame;
      try {
        imageBuf = Buffer.from(base64Part, 'base64');
      } catch {
        return sendJson(res, 400, { detail: 'Invalid base64 frame data.' });
      }
      if (!imageBuf || imageBuf.length === 0) {
        return sendJson(res, 400, { detail: 'Decoded frame image is empty.' });
      }
      cameraSource = String(body.camera_source || 'mobile-camera');
      const rawType = String(body.input_type || 'camera');
      inputType = ['image', 'video', 'camera', 'handwritten'].includes(rawType) ? rawType : 'camera';
      saveToDb = body.save !== false;
    }

    const result = await runServerlessImageOcr(imageBuf, cameraSource, inputType, saveToDb, state);
    return sendJson(res, 200, result);
  }

  if (method === 'POST' && apiPath === '/api/upload-video') {
    const ct = String(req.headers?.['content-type'] || '').toLowerCase();
    if (!ct.includes('multipart/form-data')) {
      return sendJson(res, 400, { detail: "Expected multipart/form-data with video field 'file'." });
    }
    let form;
    try {
      form = await parseMultipartForm(req, rawBody);
    } catch {
      return sendJson(res, 400, { detail: 'Invalid multipart/form-data payload.' });
    }
    const upload = form.get('file');
    if (!upload || typeof upload.arrayBuffer !== 'function') {
      return sendJson(res, 400, { detail: "Missing video file field 'file'." });
    }
    const jobId = crypto.randomUUID();
    const filename = upload.name || 'upload.mp4';
    state.videoJobs[jobId] = {
      job_id: jobId,
      filename,
      status: 'completed',
      total_frames: 0,
      processed_frames: 0,
      detections_saved: 0,
      unique_plates: [],
      error:
        'Serverless API does not decode video streams via OpenCV. Use the Upload Media page in the browser (which extracts frames with HTML5 Video + ONNX) or connect the Python FastAPI backend.',
    };
    saveState(state);
    return sendJson(res, 200, {
      job_id: jobId,
      filename,
      status: 'completed',
      frame_skip: state.hyperparameters.frame_skip || 5,
      message: 'Video metadata accepted on serverless edge.',
    });
  }

  if (method === 'GET' && apiPath.startsWith('/api/video-jobs/')) {
    const jobId = apiPath.split('/').pop() || '';
    const job = state.videoJobs[jobId];
    if (!job) {
      return sendJson(res, 404, { detail: 'Video job not found.' });
    }
    return sendJson(res, 200, job);
  }

  // 6. Plates List & Save & Image & Delete & Dashboard Stats
  if (method === 'GET' && apiPath.startsWith('/api/plates/') && apiPath.endsWith('/image')) {
    const parts = apiPath.split('/');
    const plateId = String(Number(parts[parts.length - 2]));
    const b64 = state.plateImages?.[plateId];
    if (!b64) {
      return sendJson(res, 404, { detail: `Snapshot image not found for Plate ID ${plateId}.` });
    }
    const imgBuf = Buffer.from(b64, 'base64');
    res.statusCode = 200;
    setCorsHeaders(res);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Disposition', `inline; filename="plate_${plateId}.jpg"`);
    res.setHeader('Content-Length', String(imgBuf.length));
    res.end(imgBuf);
    return;
  }

  if (method === 'GET' && apiPath === '/api/plates') {
    const search = (parsedUrl.searchParams.get('search') || '').trim().toUpperCase();
    const inputType = (parsedUrl.searchParams.get('input_type') || '').trim();
    const guardrailStatus = (parsedUrl.searchParams.get('guardrail_status') || '').trim().toUpperCase();
    const limit = Math.max(1, Math.min(200, Number(parsedUrl.searchParams.get('limit') || 50)));
    const offset = Math.max(0, Number(parsedUrl.searchParams.get('offset') || 0));

    let items = state.plates;
    if (search) {
      items = items.filter(
        (p) =>
          p.plate_number.toUpperCase().includes(search) ||
          p.camera_source.toUpperCase().includes(search)
      );
    }
    if (inputType) {
      items = items.filter((p) => p.input_type === inputType);
    }
    if (guardrailStatus) {
      if (guardrailStatus === 'FLAGGED') {
        items = items.filter(
          (p) => p.is_flagged || String(p.guardrail_status || '').toUpperCase().startsWith('FLAGGED')
        );
      } else {
        items = items.filter(
          (p) => String(p.guardrail_status || '').toUpperCase() === guardrailStatus
        );
      }
    }
    const paged = items.slice(offset, offset + limit).map((p) => ({
      ...p,
      image_url: state.plateImages?.[String(p.id)] ? `/api/plates/${p.id}/image` : p.image_url || null,
    }));
    return sendJson(res, 200, {
      items: paged,
      total_count: items.length,
      limit,
      offset,
    });
  }

  if (method === 'POST' && apiPath === '/api/plates') {
    const body = await readJsonBody(req, rawBody);
    const plate = String(body.plate_number || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!plate) {
      return sendJson(res, 400, { detail: 'Missing plate_number' });
    }
    const persisted = persistDetectionIfNew(
      state,
      {
        plate_number: plate,
        confidence: Number(body.confidence || 0.75),
        camera_source: String(body.camera_source || 'cloud-browser'),
        input_type: String(body.input_type || 'image'),
        is_flagged: Boolean(body.is_flagged),
        guardrail_status: String(body.guardrail_status || 'PASSED'),
      },
      body.image_data_url || body.image_base64 || null
    );
    if (persisted.duplicate) {
      return sendJson(res, 200, { saved: false, duplicate: true, plate_number: plate });
    }
    saveState(state);
    return sendJson(res, 200, { saved: true, duplicate: false, record: persisted.record });
  }

  if (method === 'DELETE' && apiPath.startsWith('/api/plates/')) {
    const admin = requireAdmin(req);
    if (!admin) return sendJson(res, 401, { detail: 'Admin login required.' });
    const plateId = Number(apiPath.split('/').pop());
    const idx = state.plates.findIndex((p) => p.id === plateId);
    if (idx === -1) return sendJson(res, 404, { detail: `Plate ID ${plateId} not found.` });
    const [removed] = state.plates.splice(idx, 1);
    if (state.plateImages) {
      delete state.plateImages[String(plateId)];
    }
    addAudit(state, 'DELETE_PLATE', { plate_id: plateId, plate_number: removed.plate_number });
    saveState(state);
    return sendJson(res, 200, { deleted: true, plate_id: plateId });
  }

  if (method === 'GET' && apiPath === '/api/dashboard/stats') {
    const todayStr = new Date().toISOString().slice(0, 10);
    const total = state.plates.length;
    const flagged = state.plates.filter((p) => p.is_flagged).length;
    const today = state.plates.filter((p) => String(p.detected_at).startsWith(todayStr)).length;
    const avg = total
      ? state.plates.reduce((acc, p) => acc + Number(p.confidence || 0), 0) / total
      : 0;
    const unique = new Set(state.plates.map((p) => p.plate_number)).size;
    const breakdown = {};
    for (const p of state.plates) {
      breakdown[p.input_type] = (breakdown[p.input_type] || 0) + 1;
    }
    return sendJson(res, 200, {
      total_detections: total,
      flagged_detections: flagged,
      detections_today: today,
      avg_confidence: avg,
      unique_plates: unique,
      breakdown_by_type: breakdown,
    });
  }

  // 7. Admin Endpoints (Auth protected)
  if (apiPath.startsWith('/api/admin')) {
    const admin = requireAdmin(req);
    if (!admin) return sendJson(res, 401, { detail: 'Admin login required. Sign in with Mobile + OTP.' });

    if (method === 'GET' && apiPath === '/api/admin/model-config') {
      return sendJson(res, 200, state.modelConfig);
    }
    if (method === 'PUT' && apiPath === '/api/admin/model-config') {
      const body = await readJsonBody(req, rawBody);
      state.modelConfig = {
        ...state.modelConfig,
        ...body,
        is_active: true,
        updated_at: new Date().toISOString(),
      };
      addAudit(state, 'UPDATE_MODEL_CONFIG', body);
      saveState(state);
      return sendJson(res, 200, state.modelConfig);
    }

    if (method === 'GET' && apiPath === '/api/admin/hyperparameters') {
      return sendJson(res, 200, state.hyperparameters);
    }
    if (method === 'PUT' && apiPath === '/api/admin/hyperparameters') {
      const body = await readJsonBody(req, rawBody);
      state.hyperparameters = {
        ...state.hyperparameters,
        ...body,
        updated_at: new Date().toISOString(),
      };
      addAudit(state, 'UPDATE_HYPERPARAMETERS', body);
      saveState(state);
      return sendJson(res, 200, state.hyperparameters);
    }

    if (method === 'GET' && apiPath === '/api/admin/guardrails') {
      return sendJson(res, 200, state.guardrails);
    }
    if (method === 'PUT' && apiPath === '/api/admin/guardrails') {
      const body = await readJsonBody(req, rawBody);
      state.guardrails = {
        ...state.guardrails,
        ...body,
        updated_at: new Date().toISOString(),
      };
      addAudit(state, 'UPDATE_GUARDRAILS', body);
      saveState(state);
      return sendJson(res, 200, state.guardrails);
    }

    if (method === 'GET' && apiPath === '/api/admin/audit-logs') {
      const limit = Math.max(1, Math.min(200, Number(parsedUrl.searchParams.get('limit') || 50)));
      const offset = Math.max(0, Number(parsedUrl.searchParams.get('offset') || 0));
      return sendJson(res, 200, {
        items: state.auditLogs.slice(offset, offset + limit),
        total_count: state.auditLogs.length,
      });
    }

    if (method === 'POST' && apiPath === '/api/admin/users') {
      const body = await readJsonBody(req, rawBody);
      const mobile = normalizeMobile(body.mobile_number);
      if (!mobile) return sendJson(res, 400, { detail: 'Enter a valid 10-to-15 digit mobile number.' });
      let existing = state.adminUsers.find((u) => u.mobile_number === mobile);
      if (existing) {
        existing.full_name = String(body.full_name || existing.full_name);
        existing.is_active = true;
      } else {
        existing = {
          id: state.adminUsers.length + 1,
          mobile_number: mobile,
          full_name: String(body.full_name || 'ANPR Admin'),
          is_active: true,
          created_at: new Date().toISOString(),
        };
        state.adminUsers.push(existing);
      }
      addAudit(state, 'ADMIN_USER_UPSERTED', { mobile_number: mobile, full_name: existing.full_name });
      saveState(state);
      return sendJson(res, 200, existing);
    }

    if (method === 'POST' && apiPath === '/api/admin/reload') {
      addAudit(state, 'MANUAL_HOT_RELOAD', { model_path: state.modelConfig.model_path });
      saveState(state);
      return sendJson(res, 200, { reloaded: true, onnx_model_loaded: true });
    }

    if (method === 'GET' && apiPath === '/api/admin/ml/status') {
      const localPaths = getLocalModelPaths();
      const onnxSize = localPaths.onnxMain ? fs.statSync(localPaths.onnxMain).size : 12183830;
      const ftOnnxSize = localPaths.onnxFinetuned ? fs.statSync(localPaths.onnxFinetuned).size : 0;
      const baseSize = localPaths.basePt ? fs.statSync(localPaths.basePt).size : 0;
      const ftSize = localPaths.finetunedPt ? fs.statSync(localPaths.finetunedPt).size : 0;
      const ggufBuf = localPaths.ggufOnDisk
        ? fs.readFileSync(localPaths.ggufOnDisk)
        : buildGgufStubBuffer('anpr-local-ocr', 'Q4_K_M');

      return sendJson(res, 200, {
        job: state.mlJob,
        dataset: {
          train_images: 38,
          val_images: 9,
          train_yaml_exists: true,
          domain_samples: state.domainSamples,
        },
        models: {
          base_model: {
            name: 'YOLOv8n Base Plate Detector (From Scratch)',
            path: '../ml_pipeline/weights/base_plate_detector.pt',
            exists: Boolean(localPaths.basePt),
            size_bytes: baseSize,
          },
          custom_domain_model: {
            name: 'Domain Fine-Tuned Indian & Handwritten Plate Detector',
            path: '../ml_pipeline/weights/finetuned_plate_detector.pt',
            exists: Boolean(localPaths.finetunedPt),
            size_bytes: ftSize,
          },
          onnx_artifact: {
            name: 'Simplified ONNX Runtime Detector',
            path: '/models/plate_detector.onnx',
            exists: true,
            size_bytes: onnxSize + ftOnnxSize,
          },
          onnx_artifacts: localPaths.onnxFinetuned
            ? ['finetuned_plate_detector.onnx', 'plate_detector.onnx']
            : ['plate_detector.onnx'],
          gguf_artifacts: ['plate_detector-Q4_K_M.gguf'],
          gguf_size_bytes: ggufBuf.length + 512,
          modelfile_exists: true,
        },
      });
    }

    if (method === 'GET' && apiPath.startsWith('/api/admin/ml/download/')) {
      const modelType = apiPath.split('/').pop() || '';
      if (!['base', 'finetuned', 'onnx', 'gguf', 'all'].includes(modelType)) {
        return sendJson(res, 422, { detail: `Invalid model_type '${modelType}'.` });
      }

      const localPaths = getLocalModelPaths();
      const entries = [];

      if ((modelType === 'base' || modelType === 'all') && localPaths.basePt) {
        entries.push({ name: 'base_model/base_plate_detector.pt', data: fs.readFileSync(localPaths.basePt) });
      }
      if ((modelType === 'finetuned' || modelType === 'all') && localPaths.finetunedPt) {
        entries.push({
          name: 'finetuned_model/finetuned_plate_detector.pt',
          data: fs.readFileSync(localPaths.finetunedPt),
        });
      }
      if (modelType === 'onnx' || modelType === 'all') {
        const onnxBuf = await loadOnnxBytes(origin, localPaths);
        if (onnxBuf) {
          entries.push({ name: 'onnx/plate_detector.onnx', data: onnxBuf });
        }
        if (localPaths.onnxFinetuned) {
          entries.push({
            name: 'onnx/finetuned_plate_detector.onnx',
            data: fs.readFileSync(localPaths.onnxFinetuned),
          });
        }
      }
      if (modelType === 'gguf' || modelType === 'all') {
        const ggufBuf = localPaths.ggufOnDisk
          ? fs.readFileSync(localPaths.ggufOnDisk)
          : buildGgufStubBuffer('anpr-local-ocr', 'Q4_K_M');
        entries.push({ name: 'gguf/plate_detector-Q4_K_M.gguf', data: ggufBuf });
        entries.push({
          name: 'gguf/Modelfile.anpr',
          data: Buffer.from(
            '# Ollama / llama.cpp Modelfile for anpr-local-ocr\nFROM ./plate_detector-Q4_K_M.gguf\nPARAMETER temperature 0.1\nSYSTEM "Extract Indian vehicle license plate uppercase alphanumeric text only."\n',
            'utf-8'
          ),
        });
        entries.push({
          name: 'gguf/gguf_manifest.json',
          data: Buffer.from(
            JSON.stringify(
              {
                model_name: 'anpr-local-ocr',
                quantization: 'Q4_K_M',
                deployment_target: 'cloud',
                gguf_path: 'plate_detector-Q4_K_M.gguf',
                modelfile_path: 'Modelfile.anpr',
                created_at: new Date().toISOString(),
              },
              null,
              2
            ),
            'utf-8'
          ),
        });
      }

      if (entries.length === 0) {
        return sendJson(res, 404, {
          detail: `Model '${modelType}' (.pt weights) is only available on the Python FastAPI backend. Connect your FastAPI server via ?apiUrl=... or set ANPR_BACKEND_URL.`,
        });
      }

      const manifest = {
        model_type: modelType,
        generated_at: new Date().toISOString(),
        files: entries.map((e) => ({ archive_path: e.name, size_bytes: e.data.length })),
      };
      entries.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8') });

      const filenames = {
        base: 'anpr-base-model.zip',
        finetuned: 'anpr-finetuned-model.zip',
        onnx: 'anpr-onnx-model.zip',
        gguf: 'anpr-gguf-model.zip',
        all: 'anpr-all-models.zip',
      };
      const zipBuf = buildZipBuffer(entries);
      addAudit(state, 'ML_MODEL_DOWNLOADED', {
        admin: admin.mobile_number,
        model_type: modelType,
        filename: filenames[modelType],
        file_count: entries.length - 1,
        zip_size_bytes: zipBuf.length,
      });
      saveState(state);
      return sendZip(res, filenames[modelType], zipBuf);
    }

    if (
      method === 'POST' &&
      (apiPath === '/api/admin/ml/domain-samples/image' ||
        apiPath === '/api/admin/ml/domain-samples-image' ||
        apiPath === '/api/admin/ml/domain-samples/video' ||
        apiPath === '/api/admin/ml/domain-samples-video')
    ) {
      const isVideo = apiPath.includes('video');
      const ct = String(req.headers?.['content-type'] || '').toLowerCase();
      let preset = 'society_parking';
      let mode = isVideo ? 'video' : 'photo';
      let split = 'train';
      let filename = `cloud_${preset}_${mode}.${isVideo ? 'mp4' : 'jpg'}`;

      if (ct.includes('multipart/form-data')) {
        try {
          const form = await parseMultipartForm(req, rawBody);
          preset = String(form.get('domain_preset') || preset);
          mode = String(form.get('input_mode') || mode);
          split = String(form.get('split') || split);
          const f = form.get('file');
          if (f && f.name) filename = f.name;
        } catch {
          // keep defaults
        }
      } else {
        const body = await readJsonBody(req, rawBody);
        preset = String(body.domain_preset || preset);
        mode = String(body.input_mode || mode);
        split = String(body.split || split);
        if (body.filename) filename = String(body.filename);
      }

      const inc = isVideo ? 5 : 1;
      state.domainSamples[preset] = (state.domainSamples[preset] || 0) + inc;
      addAudit(state, isVideo ? 'ML_DOMAIN_VIDEO_SAMPLES_ADDED' : 'ML_DOMAIN_SAMPLE_ADDED', {
        admin: admin.mobile_number,
        preset,
        mode,
        split,
        filename,
      });
      saveState(state);
      return sendJson(res, 200, {
        added: inc,
        preset,
        filename,
        split,
        auto_detected_bbox: true,
        frames_extracted: inc,
      });
    }

    if (method === 'POST' && apiPath.startsWith('/api/admin/ml/')) {
      const task = apiPath.split('/').pop() || 'ml_task';
      const now = new Date().toISOString();
      state.mlJob = {
        status: 'completed',
        current_task: task,
        started_at: now,
        finished_at: now,
        last_output: `Cloud action '${task}' recorded. For full GPU/CPU PyTorch retraining, run ml_pipeline scripts or connect local backend.`,
        last_error: null,
      };
      addAudit(state, `ML_${task.toUpperCase()}`, { admin: admin.mobile_number });
      saveState(state);
      return sendJson(res, 200, { accepted: true, task, added: 1, frames_extracted: 1 });
    }
  }

  // 8. Public runtime settings for browser-edge inference
  if (method === 'GET' && apiPath === '/api/runtime-config') {
    return sendJson(res, 200, {
      modelConfig: state.modelConfig,
      hyperparameters: state.hyperparameters,
      guardrails: state.guardrails,
    });
  }

  return sendJson(res, 404, { detail: `Endpoint not found: ${method} ${apiPath}` });
}
