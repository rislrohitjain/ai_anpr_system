import { HttpClient, HttpParams, HttpResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import {
  AuditLogsResponse,
  AdminUserRecord,
  DashboardStatsResponse,
  DetectImageResponse,
  Guardrails,
  HealthResponse,
  Hyperparameters,
  InputType,
  MlServiceHealth,
  MlStudioStatus,
  ModelConfig,
  ModelDownloadType,
  PlatesListResponse,
  VideoJobStatus,
  VideoUploadResponse,
} from '../models/anpr.models';

@Injectable({ providedIn: 'root' })
export class AnprApiService {
  private readonly http = inject(HttpClient);

  private readonly defaultLanIp = '192.168.137.1';
  private readonly rawHostname =
    typeof window !== 'undefined' && window.location.hostname
      ? window.location.hostname
      : this.defaultLanIp;

  readonly isPublicHost = (() => {
    const h = this.rawHostname;
    if (h === 'localhost' || h === '127.0.0.1') return false;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
    return true;
  })();

  readonly host = this.isPublicHost || this.rawHostname === 'localhost' || this.rawHostname === '127.0.0.1'
    ? this.defaultLanIp
    : this.rawHostname;

  private readonly isHttps =
    typeof window !== 'undefined' && window.location.protocol === 'https:';
  private readonly httpScheme = this.isHttps ? 'https' : 'http';
  private readonly wsScheme = this.isHttps ? 'wss' : 'ws';

  private readCustomOrigin(): string | null {
    if (typeof window === 'undefined') return null;
    const qp = new URLSearchParams(window.location.search).get('apiUrl');
    if (qp) {
      const cleaned = qp.replace(/\/+$/, '');
      localStorage.setItem('ai_anpr_api_origin', cleaned);
      return cleaned;
    }
    return localStorage.getItem('ai_anpr_api_origin');
  }

  private customApiOrigin = this.readCustomOrigin();

  get activeApiOrigin(): string {
    return this.customApiOrigin || `${this.httpScheme}://${this.host}:7002`;
  }

  get apiBase(): string {
    return `${this.activeApiOrigin}/api`;
  }

  get wsUrl(): string {
    if (this.customApiOrigin) {
      return `${this.customApiOrigin.replace(/^http/i, 'ws').replace(/:7002$/, ':7004')}/ws/live-scan`;
    }
    return `${this.wsScheme}://${this.host}:7004/ws/live-scan`;
  }

  get mlBase(): string {
    return `${this.httpScheme}://${this.host}:7005/api/ml`;
  }

  setCustomApiOrigin(origin: string): void {
    const cleaned = origin.trim().replace(/\/+$/, '');
    if (typeof window !== 'undefined') {
      if (cleaned) {
        localStorage.setItem('ai_anpr_api_origin', cleaned);
      } else {
        localStorage.removeItem('ai_anpr_api_origin');
      }
    }
    this.customApiOrigin = cleaned || null;
  }

  getHealth(): Observable<HealthResponse> {
    return this.http.get<HealthResponse>(`${this.apiBase}/health`);
  }

  detectImage(
    file: File,
    cameraSource = 'upload-photo',
    inputType: InputType = 'image'
  ): Observable<DetectImageResponse> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('camera_source', cameraSource);
    formData.append('input_type', inputType);
    return this.http.post<DetectImageResponse>(`${this.apiBase}/detect-image`, formData);
  }

  uploadVideo(file: File, cameraSource = 'video-upload'): Observable<VideoUploadResponse> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('camera_source', cameraSource);
    return this.http.post<VideoUploadResponse>(`${this.apiBase}/upload-video`, formData);
  }

  getVideoJobStatus(jobId: string): Observable<VideoJobStatus> {
    return this.http.get<VideoJobStatus>(`${this.apiBase}/video-jobs/${jobId}`);
  }

  processFrameBase64(
    frameDataUrl: string,
    cameraSource = 'mobile-camera-http',
    save = true
  ): Observable<DetectImageResponse> {
    return this.http.post<DetectImageResponse>(`${this.apiBase}/process-frame`, {
      frame: frameDataUrl,
      camera_source: cameraSource,
      input_type: 'camera',
      save,
    });
  }

  getPlates(
    search = '',
    inputType = '',
    limit = 50,
    offset = 0
  ): Observable<PlatesListResponse> {
    let params = new HttpParams().set('limit', limit).set('offset', offset);
    if (search.trim()) {
      params = params.set('search', search.trim());
    }
    if (inputType.trim()) {
      params = params.set('input_type', inputType.trim());
    }
    return this.http.get<PlatesListResponse>(`${this.apiBase}/plates`, { params });
  }

  deletePlate(plateId: number): Observable<{ deleted: boolean; plate_id: number }> {
    return this.http.delete<{ deleted: boolean; plate_id: number }>(
      `${this.apiBase}/plates/${plateId}`
    );
  }

  getDashboardStats(): Observable<DashboardStatsResponse> {
    return this.http.get<DashboardStatsResponse>(`${this.apiBase}/dashboard/stats`);
  }

  getModelConfig(): Observable<ModelConfig> {
    return this.http.get<ModelConfig>(`${this.apiBase}/admin/model-config`);
  }

  updateModelConfig(config: ModelConfig): Observable<ModelConfig> {
    return this.http.put<ModelConfig>(`${this.apiBase}/admin/model-config`, config);
  }

  getHyperparameters(): Observable<Hyperparameters> {
    return this.http.get<Hyperparameters>(`${this.apiBase}/admin/hyperparameters`);
  }

  updateHyperparameters(hp: Hyperparameters): Observable<Hyperparameters> {
    return this.http.put<Hyperparameters>(`${this.apiBase}/admin/hyperparameters`, hp);
  }

  getGuardrails(): Observable<Guardrails> {
    return this.http.get<Guardrails>(`${this.apiBase}/admin/guardrails`);
  }

  updateGuardrails(rules: Guardrails): Observable<Guardrails> {
    return this.http.put<Guardrails>(`${this.apiBase}/admin/guardrails`, rules);
  }

  getAuditLogs(limit = 50, offset = 0): Observable<AuditLogsResponse> {
    const params = new HttpParams().set('limit', limit).set('offset', offset);
    return this.http.get<AuditLogsResponse>(`${this.apiBase}/admin/audit-logs`, { params });
  }

  triggerHotReload(): Observable<{ reloaded: boolean; onnx_model_loaded: boolean }> {
    return this.http.post<{ reloaded: boolean; onnx_model_loaded: boolean }>(
      `${this.apiBase}/admin/reload`,
      {}
    );
  }

  upsertAdminUser(mobileNumber: string, fullName: string): Observable<AdminUserRecord> {
    return this.http.post<AdminUserRecord>(`${this.apiBase}/admin/users`, {
      mobile_number: mobileNumber,
      full_name: fullName,
    });
  }

  getMlStudioStatus(): Observable<MlStudioStatus> {
    return this.http.get<MlStudioStatus>(`${this.apiBase}/admin/ml/status`);
  }

  prepareDatasetFromAdmin(): Observable<{ accepted: boolean; task: string }> {
    return this.http.post<{ accepted: boolean; task: string }>(
      `${this.apiBase}/admin/ml/prepare-dataset`,
      {}
    );
  }

  trainBaseModelFromAdmin(payload: {
    epochs: number;
    batch: number;
    imgsz: number;
    lr0: number;
  }): Observable<{ accepted: boolean; task: string }> {
    return this.http.post<{ accepted: boolean; task: string }>(
      `${this.apiBase}/admin/ml/train-base`,
      payload
    );
  }

  finetuneDomainFromAdmin(payload: {
    domain_preset: string;
    epochs: number;
    batch: number;
    imgsz: number;
    lr0: number;
    freeze: number;
    degrees: number;
    mosaic: number;
  }): Observable<{ accepted: boolean; task: string }> {
    return this.http.post<{ accepted: boolean; task: string }>(
      `${this.apiBase}/admin/ml/finetune-domain`,
      payload
    );
  }

  convertModelFromAdmin(payload: {
    format: 'onnx' | 'gguf';
    imgsz: number;
    simplify: boolean;
    quantization: string;
    model_name: string;
    deployment_target: 'local' | 'cloud';
  }): Observable<{ accepted: boolean; task: string }> {
    return this.http.post<{ accepted: boolean; task: string }>(
      `${this.apiBase}/admin/ml/convert`,
      payload
    );
  }

  downloadModelZip(modelType: ModelDownloadType): Observable<HttpResponse<Blob>> {
    return this.http.get(`${this.apiBase}/admin/ml/download/${modelType}`, {
      responseType: 'blob',
      observe: 'response',
    });
  }

  uploadDomainImageSample(
    file: File | Blob,
    domainPreset: string,
    inputMode: 'camera' | 'photo' | 'handwritten',
    plateHint = '',
    split: 'train' | 'val' = 'train'
  ): Observable<{ added: number; filename: string; split: string; auto_detected_bbox: boolean }> {
    const form = new FormData();
    form.append('file', file, file instanceof File ? file.name : `camera_${Date.now()}.jpg`);
    form.append('domain_preset', domainPreset);
    form.append('input_mode', inputMode);
    form.append('plate_hint', plateHint);
    form.append('split', split);
    return this.http.post<{
      added: number;
      filename: string;
      split: string;
      auto_detected_bbox: boolean;
    }>(`${this.apiBase}/admin/ml/domain-samples/image`, form);
  }

  uploadDomainVideoSample(
    file: File,
    domainPreset: string,
    frameStep = 15,
    maxFrames = 20
  ): Observable<{ frames_extracted: number; preset: string }> {
    const form = new FormData();
    form.append('file', file);
    form.append('domain_preset', domainPreset);
    form.append('frame_step', String(frameStep));
    form.append('max_frames', String(maxFrames));
    return this.http.post<{ frames_extracted: number; preset: string }>(
      `${this.apiBase}/admin/ml/domain-samples/video`,
      form
    );
  }

  getMlHealth(): Observable<MlServiceHealth> {
    return this.http.get<MlServiceHealth>(`${this.mlBase}/health`);
  }

  triggerMlTask(
    task: 'prepare-dataset' | 'train-base' | 'finetune' | 'export-onnx',
    body: Record<string, unknown> = {}
  ): Observable<{ accepted: boolean; task: string }> {
    return this.http.post<{ accepted: boolean; task: string }>(`${this.mlBase}/${task}`, body);
  }
}
