export type InputType = 'image' | 'video' | 'camera' | 'handwritten';

export interface BoundingBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface PlateDetectionItem {
  plate_number: string;
  raw_ocr_text: string;
  confidence: number;
  detector_confidence: number;
  ocr_confidence: number;
  bbox: BoundingBox;
  guardrail_status: string;
  is_flagged: boolean;
  is_duplicate: boolean;
  saved: boolean;
  plate_id?: number | null;
  image_url?: string | null;
  camera_source: string;
  input_type: InputType;
  detected_at?: string | null;
}

export interface DetectImageResponse {
  app_name: string;
  count: number;
  saved_count: number;
  latency_ms: number;
  frame_width: number;
  frame_height: number;
  detections: PlateDetectionItem[];
  notes: string[];
}

export interface VideoUploadResponse {
  job_id: string;
  filename: string;
  status: string;
  frame_skip: number;
  message: string;
}

export interface VideoJobStatus {
  job_id: string;
  filename: string;
  status: 'processing' | 'completed' | 'failed' | string;
  total_frames: number;
  processed_frames: number;
  detections_saved: number;
  unique_plates: string[];
  error?: string | null;
}

export interface DetectedPlateRecord {
  id: number;
  plate_number: string;
  confidence: number;
  camera_source: string;
  input_type: string;
  is_flagged: boolean;
  guardrail_status: string;
  detected_at: string;
  image_url?: string | null;
}

export interface PlatesListResponse {
  items: DetectedPlateRecord[];
  total_count: number;
  limit: number;
  offset: number;
}

export interface DashboardStatsResponse {
  total_detections: number;
  flagged_detections: number;
  detections_today: number;
  avg_confidence: number;
  unique_plates: number;
  breakdown_by_type: Record<string, number>;
}

export interface ModelConfig {
  id?: number;
  config_name: string;
  model_path: string;
  base_model_path: string;
  ocr_engine: string;
  deployment_target: 'local' | 'cloud';
  export_format: 'onnx' | 'gguf';
  cloud_endpoint: string;
  local_llm_enabled: boolean;
  local_llm_model_name: string;
  local_llm_endpoint: string;
  is_active?: boolean;
  updated_at?: string;
}

export interface Hyperparameters {
  id?: number;
  conf_threshold: number;
  iou_threshold: number;
  imgsz: number;
  frame_skip: number;
  dedupe_window_sec: number;
  ocr_min_confidence: number;
  max_detections: number;
  rotation_correction: boolean;
  updated_at?: string;
}

export interface Guardrails {
  id?: number;
  min_plate_length: number;
  max_plate_length: number;
  allowed_regex: string;
  indian_plate_strict_mode: boolean;
  block_duplicate_within_sec: number;
  max_upload_size_mb: number;
  auto_flag_low_conf_below: number;
  rate_limit_per_min: number;
  updated_at?: string;
}

export interface AuditLogRecord {
  id: number;
  action: string;
  details: Record<string, unknown>;
  created_at: string;
}

export interface AuditLogsResponse {
  items: AuditLogRecord[];
  total_count: number;
}

export interface HealthResponse {
  app_name: string;
  status: string;
  postgres_connected: boolean;
  onnx_model_loaded: boolean;
  onnx_model_path: string;
  ocr_engine: string;
  ws_worker_reachable: boolean;
  timestamp: string;
}

export interface MlServiceHealth {
  service: string;
  status: string;
  job: {
    status: string;
    current_task: string | null;
    started_at: string | null;
    finished_at: string | null;
    last_result: unknown;
    last_error: string | null;
  };
  dataset: {
    train_images: number;
    val_images: number;
    train_yaml_exists: boolean;
    domain_samples?: Record<string, number>;
  };
  weights: {
    base_pt: boolean;
    finetuned_pt: boolean;
    onnx: boolean;
  };
}

export interface OtpRequestResponse {
  sent: boolean;
  mobile_number: string;
  expires_in_sec: number;
  message: string;
  dev_otp_hint?: string | null;
}

export interface AdminIdentity {
  admin_id: number;
  mobile_number: string;
  full_name: string;
  expires_at: string;
}

export interface AdminSessionResponse {
  access_token: string;
  token_type: string;
  admin: AdminIdentity;
}

export interface AdminUserRecord {
  id: number;
  mobile_number: string;
  full_name: string;
  is_active: boolean;
  created_at: string;
}

export type ModelDownloadType = 'base' | 'finetuned' | 'onnx' | 'gguf' | 'all';

export interface MlStudioStatus {
  job: {
    status: string;
    current_task: string | null;
    started_at: string | null;
    finished_at: string | null;
    last_output: string;
    last_error: string | null;
  };
  dataset: {
    train_images: number;
    val_images: number;
    train_yaml_exists: boolean;
    domain_samples?: Record<string, number>;
  };
  models: {
    base_model: { name: string; path: string; exists: boolean; size_bytes?: number };
    custom_domain_model: { name: string; path: string; exists: boolean; size_bytes?: number };
    onnx_artifact: { name: string; path: string; exists: boolean; size_bytes?: number };
    onnx_artifacts?: string[];
    gguf_artifacts: string[];
    gguf_size_bytes?: number;
    modelfile_exists: boolean;
  };
}
