export interface ApiEndpointDoc {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'WS';
  path: string;
  category: 'Auth' | 'Inference & Plates' | 'Admin Config' | 'ML Studio';
  access: 'Public' | 'Admin Bearer';
  summary: string;
}

export const API_ENDPOINTS_CATALOG: ApiEndpointDoc[] = [
  { method: 'GET', path: '/docs', category: 'Auth', access: 'Public', summary: 'Interactive Swagger UI documentation' },
  { method: 'GET', path: '/openapi.json', category: 'Auth', access: 'Public', summary: 'OpenAPI 3.0 schema specification' },
  { method: 'GET', path: '/api/health', category: 'Auth', access: 'Public', summary: 'System, PostgreSQL, ONNX & WS worker health' },
  { method: 'GET', path: '/api/runtime-config', category: 'Auth', access: 'Public', summary: 'Active hyperparameters & guardrails for edge/browser' },
  { method: 'POST', path: '/api/auth/request-otp', category: 'Auth', access: 'Public', summary: 'Generate 6-digit OTP for registered Admin mobile' },
  { method: 'POST', path: '/api/auth/verify-otp', category: 'Auth', access: 'Public', summary: 'Verify OTP and issue 24h Admin Bearer token' },
  { method: 'GET', path: '/api/auth/me', category: 'Auth', access: 'Admin Bearer', summary: 'Verify active Admin session identity' },
  { method: 'POST', path: '/api/auth/logout', category: 'Auth', access: 'Public', summary: 'Revoke current Admin Bearer session' },
  { method: 'POST', path: '/api/detect-image', category: 'Inference & Plates', access: 'Public', summary: 'Detect license plate from uploaded photo/handwritten image' },
  { method: 'POST', path: '/api/upload-video', category: 'Inference & Plates', access: 'Public', summary: 'Upload video for async background frame inference' },
  { method: 'GET', path: '/api/video-jobs/{job_id}', category: 'Inference & Plates', access: 'Public', summary: 'Check async video processing job status' },
  { method: 'POST', path: '/api/process-frame', category: 'Inference & Plates', access: 'Public', summary: 'Process single live camera frame (base64/multipart)' },
  { method: 'WS', path: '/ws/live-scan (port 7004)', category: 'Inference & Plates', access: 'Public', summary: 'Real-time WebSocket camera stream inference' },
  { method: 'GET', path: '/ws/health (port 7004)', category: 'Inference & Plates', access: 'Public', summary: 'WebSocket worker health check' },
  { method: 'GET', path: '/api/plates', category: 'Inference & Plates', access: 'Public', summary: 'List detected plates with search, input_type & guardrail_status filters' },
  { method: 'POST', path: '/api/plates', category: 'Inference & Plates', access: 'Public', summary: 'Save browser-edge ONNX plate detection (Vercel mode)' },
  { method: 'DELETE', path: '/api/plates/{plate_id}', category: 'Inference & Plates', access: 'Admin Bearer', summary: 'Delete plate record and write audit log' },
  { method: 'GET', path: '/api/dashboard/stats', category: 'Inference & Plates', access: 'Public', summary: 'Dashboard KPI counts and breakdown by input type' },
  { method: 'POST', path: '/api/admin/users', category: 'Admin Config', access: 'Admin Bearer', summary: 'Authorize or update Admin mobile number' },
  { method: 'GET', path: '/api/admin/model-config', category: 'Admin Config', access: 'Admin Bearer', summary: 'Get active model path, format & local/cloud target' },
  { method: 'PUT', path: '/api/admin/model-config', category: 'Admin Config', access: 'Admin Bearer', summary: 'Update model/deployment config & hot-reload' },
  { method: 'GET', path: '/api/admin/hyperparameters', category: 'Admin Config', access: 'Admin Bearer', summary: 'Get confidence, IoU, imgsz & frame_skip settings' },
  { method: 'PUT', path: '/api/admin/hyperparameters', category: 'Admin Config', access: 'Admin Bearer', summary: 'Update inference hyperparameters live' },
  { method: 'GET', path: '/api/admin/guardrails', category: 'Admin Config', access: 'Admin Bearer', summary: 'Get regex, plate lengths, strict mode & rate limits' },
  { method: 'PUT', path: '/api/admin/guardrails', category: 'Admin Config', access: 'Admin Bearer', summary: 'Update input/output guardrails live' },
  { method: 'GET', path: '/api/admin/audit-logs', category: 'Admin Config', access: 'Admin Bearer', summary: 'Fetch configuration & deletion audit log history' },
  { method: 'POST', path: '/api/admin/reload', category: 'Admin Config', access: 'Admin Bearer', summary: 'Trigger runtime hot-reload of ONNX weights & configs' },
  { method: 'GET', path: '/api/admin/ml/status', category: 'ML Studio', access: 'Admin Bearer', summary: 'Dataset counts, model artifacts & training job status' },
  { method: 'POST', path: '/api/admin/ml/prepare-dataset', category: 'ML Studio', access: 'Admin Bearer', summary: 'Download & prepare HuggingFace Indian plates dataset' },
  { method: 'POST', path: '/api/admin/ml/train-base', category: 'ML Studio', access: 'Admin Bearer', summary: 'Train YOLOv8n base plate detector from scratch' },
  { method: 'POST', path: '/api/admin/ml/finetune-domain', category: 'ML Studio', access: 'Admin Bearer', summary: 'Fine-tune for Society Parking / Angled / Handwritten' },
  { method: 'POST', path: '/api/admin/ml/convert', category: 'ML Studio', access: 'Admin Bearer', summary: 'Export/convert weights to ONNX or GGUF bundle' },
  { method: 'POST', path: '/api/admin/ml/domain-samples/image', category: 'ML Studio', access: 'Admin Bearer', summary: 'Add camera/photo/handwritten image to training set' },
  { method: 'POST', path: '/api/admin/ml/domain-samples/video', category: 'ML Studio', access: 'Admin Bearer', summary: 'Extract frames from video into domain training set' },
  { method: 'GET', path: '/api/admin/ml/download/{model_type}', category: 'ML Studio', access: 'Admin Bearer', summary: 'Download base/finetuned/onnx/gguf/all ZIP package' },
];
