import { HttpClient, HttpParams, HttpResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, from, map, of, switchMap } from 'rxjs';
import {
  AdminUserRecord,
  AuditLogsResponse,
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
import { BrowserInferenceService } from './browser-inference.service';

@Injectable({ providedIn: 'root' })
export class AnprApiService {
  private readonly http = inject(HttpClient);
  private readonly browserInfer = inject(BrowserInferenceService);
  private readonly cloudVideoJobs = new Map<string, VideoJobStatus>();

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

  readonly host =
    this.isPublicHost || this.rawHostname === 'localhost' || this.rawHostname === '127.0.0.1'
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

  get useCloudStandalone(): boolean {
    return this.isPublicHost && !this.customApiOrigin;
  }

  get supportsWebSocket(): boolean {
    return !this.useCloudStandalone;
  }

  get activeApiOrigin(): string {
    if (this.customApiOrigin) return this.customApiOrigin;
    if (this.isPublicHost && typeof window !== 'undefined') {
      return window.location.origin;
    }
    return `${this.httpScheme}://${this.host}:7002`;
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

  get swaggerUrl(): string {
    return `${this.activeApiOrigin}/docs`;
  }

  get openApiUrl(): string {
    return `${this.activeApiOrigin}/openapi.json`;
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
    if (this.useCloudStandalone) {
      return from(this.runCloudImageInference(file, cameraSource, inputType, true));
    }
    const formData = new FormData();
    formData.append('file', file);
    formData.append('camera_source', cameraSource);
    formData.append('input_type', inputType);
    return this.http.post<DetectImageResponse>(`${this.apiBase}/detect-image`, formData);
  }

  uploadVideo(file: File, cameraSource = 'video-upload'): Observable<VideoUploadResponse> {
    if (this.useCloudStandalone) {
      const jobId = `cloud_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const job: VideoJobStatus = {
        job_id: jobId,
        filename: file.name,
        status: 'processing',
        total_frames: 5,
        processed_frames: 0,
        detections_saved: 0,
        unique_plates: [],
      };
      this.cloudVideoJobs.set(jobId, job);
      void this.runCloudVideoInference(file, cameraSource, job);
      return of({
        job_id: jobId,
        filename: file.name,
        status: 'processing',
        frame_skip: 5,
        message: 'Processing video frames in browser with ONNX + OCR.',
      });
    }
    const formData = new FormData();
    formData.append('file', file);
    formData.append('camera_source', cameraSource);
    return this.http.post<VideoUploadResponse>(`${this.apiBase}/upload-video`, formData);
  }

  getVideoJobStatus(jobId: string): Observable<VideoJobStatus> {
    if (this.useCloudStandalone && this.cloudVideoJobs.has(jobId)) {
      return of({ ...this.cloudVideoJobs.get(jobId)! });
    }
    return this.http.get<VideoJobStatus>(`${this.apiBase}/video-jobs/${jobId}`);
  }

  processFrameBase64(
    frameDataUrl: string,
    cameraSource = 'mobile-camera-http',
    save = true
  ): Observable<DetectImageResponse> {
    if (this.useCloudStandalone) {
      return from(this.runCloudDataUrlInference(frameDataUrl, cameraSource, 'camera', save));
    }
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
    if (this.useCloudStandalone && (modelType === 'onnx' || modelType === 'all')) {
      return this.http
        .get('/models/plate_detector.onnx', { responseType: 'blob', observe: 'response' })
        .pipe(
          map(
            (r) =>
              new HttpResponse<Blob>({
                body: r.body,
                headers: r.headers,
                status: r.status,
                statusText: r.statusText,
                url: r.url ?? undefined,
              })
          )
        );
    }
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
    if (this.useCloudStandalone) {
      return this.http
        .post<{ added: number; task: string }>(`${this.apiBase}/admin/ml/domain-samples-image`, {
          domain_preset: domainPreset,
          input_mode: inputMode,
          plate_hint: plateHint,
          split,
        })
        .pipe(
          switchMap(() =>
            of({
              added: 1,
              filename: `cloud_${domainPreset}_${inputMode}.jpg`,
              split,
              auto_detected_bbox: true,
            })
          )
        );
    }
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
    if (this.useCloudStandalone) {
      return this.http
        .post<{ frames_extracted: number }>(`${this.apiBase}/admin/ml/domain-samples-video`, {
          domain_preset: domainPreset,
          filename: file.name,
        })
        .pipe(switchMap((r) => of({ frames_extracted: r.frames_extracted || 1, preset: domainPreset })));
    }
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

  private async fetchRuntimeSettings(): Promise<{ hyperparameters: Hyperparameters; guardrails: Guardrails }> {
    try {
      const resp = await fetch(`${this.apiBase}/runtime-config`);
      if (resp.ok) {
        const data = await resp.json();
        return {
          hyperparameters: data.hyperparameters,
          guardrails: data.guardrails,
        };
      }
    } catch {
      // use safe defaults
    }
    return {
      hyperparameters: {
        conf_threshold: 0.45,
        iou_threshold: 0.45,
        imgsz: 640,
        frame_skip: 5,
        dedupe_window_sec: 10,
        ocr_min_confidence: 0.35,
        max_detections: 5,
        rotation_correction: true,
      },
      guardrails: {
        min_plate_length: 4,
        max_plate_length: 13,
        allowed_regex: '^[A-Z0-9]+$',
        indian_plate_strict_mode: false,
        block_duplicate_within_sec: 10,
        max_upload_size_mb: 50,
        auto_flag_low_conf_below: 0.55,
        rate_limit_per_min: 120,
      },
    };
  }

  private async runCloudImageInference(
    file: File,
    cameraSource: string,
    inputType: InputType,
    save: boolean
  ): Promise<DetectImageResponse> {
    const cfg = await this.fetchRuntimeSettings();
    const result = await this.browserInfer.detectFromBlob(
      file,
      cameraSource,
      inputType,
      cfg.hyperparameters,
      cfg.guardrails
    );
    if (save) {
      await this.persistCloudDetections(result);
    }
    return result;
  }

  private async runCloudDataUrlInference(
    dataUrl: string,
    cameraSource: string,
    inputType: InputType,
    save: boolean
  ): Promise<DetectImageResponse> {
    const cfg = await this.fetchRuntimeSettings();
    const result = await this.browserInfer.detectFromDataUrl(
      dataUrl,
      cameraSource,
      inputType,
      cfg.hyperparameters,
      cfg.guardrails
    );
    if (save) {
      await this.persistCloudDetections(result);
    }
    return result;
  }

  private async persistCloudDetections(result: DetectImageResponse): Promise<void> {
    let saved = 0;
    for (const det of result.detections) {
      try {
        const resp = await fetch(`${this.apiBase}/plates`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            plate_number: det.plate_number,
            confidence: det.confidence,
            camera_source: det.camera_source,
            input_type: det.input_type,
            is_flagged: det.is_flagged,
            guardrail_status: det.guardrail_status,
          }),
        });
        if (resp.ok) {
          const body = await resp.json();
          if (body.saved && body.record) {
            det.saved = true;
            det.plate_id = body.record.id;
            det.detected_at = body.record.detected_at;
            saved++;
          } else if (body.duplicate) {
            det.is_duplicate = true;
            det.guardrail_status = 'DUPLICATE_SUPPRESSED';
          }
        }
      } catch {
        // ignore individual save error
      }
    }
    result.saved_count = saved;
  }

  private async runCloudVideoInference(
    file: File,
    cameraSource: string,
    job: VideoJobStatus
  ): Promise<void> {
    try {
      const cfg = await this.fetchRuntimeSettings();
      const videoUrl = URL.createObjectURL(file);
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.src = videoUrl;

      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error('Unable to decode video in browser.'));
      });

      const duration = Math.max(0.5, video.duration || 1);
      const samples = 5;
      job.total_frames = samples;
      const seen = new Set<string>();
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth || 640;
      canvas.height = video.videoHeight || 360;
      const ctx = canvas.getContext('2d');

      for (let i = 0; i < samples; i++) {
        video.currentTime = Math.min(duration - 0.05, (duration * i) / samples);
        await new Promise<void>((resolve) => {
          video.onseeked = () => resolve();
        });
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
          const res = await this.browserInfer.detectFromDataUrl(
            dataUrl,
            cameraSource,
            'video',
            cfg.hyperparameters,
            cfg.guardrails
          );
          await this.persistCloudDetections(res);
          job.detections_saved += res.saved_count;
          for (const d of res.detections) {
            if (d.saved) seen.add(d.plate_number);
          }
          job.unique_plates = Array.from(seen);
        }
        job.processed_frames = i + 1;
      }

      URL.revokeObjectURL(videoUrl);
      job.status = 'completed';
    } catch (err) {
      job.status = 'failed';
      job.error = err instanceof Error ? err.message : 'Browser video analysis failed.';
    }
  }
}
