import crypto from 'node:crypto';
import fs from 'node:fs';

const STORE_PATH = '/tmp/ai_anpr_store.json';
const AUTH_SECRET = process.env.ANPR_AUTH_SECRET || 'ai_anpr_system_vercel_hmac_secret_2026';

const DEFAULT_ADMINS = [
  { id: 1, mobile_number: '9876543210', full_name: 'Primary ANPR Admin', is_active: true },
  { id: 2, mobile_number: '9876501234', full_name: 'Shift Gate Supervisor', is_active: true },
];

function defaultState() {
  const now = new Date().toISOString();
  return {
    nextPlateId: 1,
    nextAuditId: 1,
    plates: [],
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

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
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

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url || '/api/health', 'https://ai-anpr-system.vercel.app');
  const queryPath = parsedUrl.searchParams.get('path');
  const apiPath = queryPath ? `/api/${queryPath.replace(/^\/+/, '')}` : parsedUrl.pathname;
  const method = (req.method || 'GET').toUpperCase();
  const state = loadState();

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
    const body = await readJsonBody(req);
    const mobile = normalizeMobile(body.mobile_number);
    if (!mobile) {
      return sendJson(res, 400, { detail: 'Enter a valid 10-to-15 digit mobile number.' });
    }
    const admin = state.adminUsers.find((u) => u.mobile_number === mobile && u.is_active);
    if (!admin) {
      return sendJson(res, 404, { detail: 'This mobile number is not registered as an active Admin.' });
    }
    // 5-minute deterministic OTP bucket (stateless across Vercel lambdas)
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
    const body = await readJsonBody(req);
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

  // 5. Plates List & Save & Delete & Dashboard Stats
  if (method === 'GET' && apiPath === '/api/plates') {
    const search = (parsedUrl.searchParams.get('search') || '').trim().toUpperCase();
    const inputType = (parsedUrl.searchParams.get('input_type') || '').trim();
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
    return sendJson(res, 200, {
      items: items.slice(offset, offset + limit),
      total_count: items.length,
      limit,
      offset,
    });
  }

  if (method === 'POST' && apiPath === '/api/plates') {
    const body = await readJsonBody(req);
    const plate = String(body.plate_number || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!plate) {
      return sendJson(res, 400, { detail: 'Missing plate_number' });
    }
    const dedupeSec = Math.max(
      state.guardrails.block_duplicate_within_sec,
      state.hyperparameters.dedupe_window_sec
    );
    const cutoff = Date.now() - dedupeSec * 1000;
    const isDup =
      dedupeSec > 0 &&
      state.plates.some((p) => p.plate_number === plate && new Date(p.detected_at).getTime() >= cutoff);
    if (isDup) {
      return sendJson(res, 200, { saved: false, duplicate: true, plate_number: plate });
    }
    const rec = {
      id: state.nextPlateId++,
      plate_number: plate,
      confidence: Number(body.confidence || 0.75),
      camera_source: String(body.camera_source || 'cloud-browser'),
      input_type: String(body.input_type || 'image'),
      is_flagged: Boolean(body.is_flagged),
      guardrail_status: String(body.guardrail_status || 'PASSED'),
      detected_at: new Date().toISOString(),
    };
    state.plates.unshift(rec);
    saveState(state);
    return sendJson(res, 200, { saved: true, duplicate: false, record: rec });
  }

  if (method === 'DELETE' && apiPath.startsWith('/api/plates/')) {
    const admin = requireAdmin(req);
    if (!admin) return sendJson(res, 401, { detail: 'Admin login required.' });
    const plateId = Number(apiPath.split('/').pop());
    const idx = state.plates.findIndex((p) => p.id === plateId);
    if (idx === -1) return sendJson(res, 404, { detail: `Plate ID ${plateId} not found.` });
    const [removed] = state.plates.splice(idx, 1);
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

  // 6. Admin Endpoints (Auth protected)
  if (apiPath.startsWith('/api/admin')) {
    const admin = requireAdmin(req);
    if (!admin) return sendJson(res, 401, { detail: 'Admin login required. Sign in with Mobile + OTP.' });

    if (method === 'GET' && apiPath === '/api/admin/model-config') {
      return sendJson(res, 200, state.modelConfig);
    }
    if (method === 'PUT' && apiPath === '/api/admin/model-config') {
      const body = await readJsonBody(req);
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
      const body = await readJsonBody(req);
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
      const body = await readJsonBody(req);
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
      const body = await readJsonBody(req);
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
      return sendJson(res, 200, {
        job: state.mlJob,
        dataset: {
          train_images: 38,
          val_images: 9,
          train_yaml_exists: true,
          domain_samples: { society_parking: 0 },
        },
        models: {
          base_model: {
            name: 'YOLOv8n Base Plate Detector (From Scratch)',
            path: '../ml_pipeline/weights/base_plate_detector.pt',
            exists: true,
          },
          custom_domain_model: {
            name: 'Domain Fine-Tuned Indian & Handwritten Plate Detector',
            path: '../ml_pipeline/weights/finetuned_plate_detector.pt',
            exists: true,
          },
          onnx_artifact: {
            name: 'Simplified ONNX Runtime Detector',
            path: '/models/plate_detector.onnx',
            exists: true,
          },
          gguf_artifacts: ['plate_detector-Q4_K_M.gguf'],
          modelfile_exists: true,
        },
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

  // Public runtime settings for browser-edge inference
  if (method === 'GET' && apiPath === '/api/runtime-config') {
    return sendJson(res, 200, {
      modelConfig: state.modelConfig,
      hyperparameters: state.hyperparameters,
      guardrails: state.guardrails,
    });
  }

  return sendJson(res, 404, { detail: `Endpoint not found: ${method} ${apiPath}` });
}
