import { CommonModule, DatePipe, JsonPipe } from '@angular/common';
import {
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  API_ENDPOINTS_CATALOG,
  ApiEndpointDoc,
} from '../../core/models/api-endpoints';
import {
  AuditLogRecord,
  Guardrails,
  Hyperparameters,
  MlStudioStatus,
  ModelConfig,
  ModelDownloadType,
} from '../../core/models/anpr.models';
import { AnprApiService } from '../../core/services/anpr-api.service';
import { AuthService } from '../../core/services/auth.service';

@Component({
  selector: 'app-admin-control',
  standalone: true,
  imports: [CommonModule, FormsModule, DatePipe, JsonPipe, RouterLink],
  templateUrl: './admin-control.component.html',
  styleUrl: './admin-control.component.scss',
})
export class AdminControlComponent implements OnInit, OnDestroy {
  readonly api = inject(AnprApiService);
  readonly auth = inject(AuthService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private domainCamStream: MediaStream | null = null;

  constructor() {
    effect(() => {
      if (!this.auth.isAuthenticated()) {
        this.stopMlPolling();
        this.stopDomainCamera();
        this.router.navigate(['/login'], {
          queryParams: { returnUrl: '/admin' },
        });
      }
    });
  }

  @ViewChild('domainVideoEl') domainVideoRef?: ElementRef<HTMLVideoElement>;

  readonly activeTab = signal<'studio' | 'deploy' | 'hyper' | 'guardrails' | 'audit' | 'apis'>('studio');
  readonly endpointFilter = signal<'All' | ApiEndpointDoc['category']>('All');
  readonly apiEndpoints: ApiEndpointDoc[] = API_ENDPOINTS_CATALOG;
  readonly filteredEndpoints = computed(() => {
    const f = this.endpointFilter();
    if (f === 'All') return this.apiEndpoints;
    return this.apiEndpoints.filter((e) => e.category === f);
  });
  readonly toastMessage = signal<string | null>(null);
  readonly errorMessage = signal<string | null>(null);
  readonly newAdminMobile = signal('');
  readonly newAdminName = signal('');
  readonly domainPlateHint = signal('');
  readonly domainSampleSplit = signal<'train' | 'val'>('train');
  readonly domainCameraActive = signal(false);
  readonly isUploadingSample = signal(false);
  readonly downloadingModel = signal<ModelDownloadType | null>(null);

  readonly modelConfig = signal<ModelConfig>({
    config_name: 'default_indian_anpr_onnx',
    model_path: '../ml_pipeline/weights/plate_detector.onnx',
    base_model_path: '../ml_pipeline/weights/base_plate_detector.pt',
    ocr_engine: 'easyocr',
    deployment_target: 'local',
    export_format: 'onnx',
    cloud_endpoint: '',
    local_llm_enabled: false,
    local_llm_model_name: '',
    local_llm_endpoint: 'http://localhost:11434',
  });

  readonly hyperparameters = signal<Hyperparameters>({
    conf_threshold: 0.45,
    iou_threshold: 0.45,
    imgsz: 640,
    frame_skip: 5,
    dedupe_window_sec: 10,
    ocr_min_confidence: 0.35,
    max_detections: 5,
    rotation_correction: true,
  });

  readonly guardrails = signal<Guardrails>({
    min_plate_length: 4,
    max_plate_length: 13,
    allowed_regex: '^[A-Z0-9]+$',
    indian_plate_strict_mode: false,
    block_duplicate_within_sec: 10,
    max_upload_size_mb: 50,
    auto_flag_low_conf_below: 0.55,
    rate_limit_per_min: 120,
  });

  readonly auditLogs = signal<AuditLogRecord[]>([]);
  readonly mlStatus = signal<MlStudioStatus | null>(null);

  readonly baseTrainParams = signal({
    epochs: 10,
    batch: 8,
    imgsz: 640,
    lr0: 0.01,
  });

  readonly domainTrainParams = signal({
    domain_preset: 'society_parking',
    epochs: 10,
    batch: 8,
    imgsz: 640,
    lr0: 0.002,
    freeze: 0,
    degrees: 18,
    mosaic: 0.8,
  });

  readonly convertParams = signal<{
    format: 'onnx' | 'gguf';
    imgsz: number;
    simplify: boolean;
    quantization: string;
    model_name: string;
    deployment_target: 'local' | 'cloud';
  }>({
    format: 'onnx',
    imgsz: 640,
    simplify: true,
    quantization: 'Q4_K_M',
    model_name: 'anpr-local-ocr',
    deployment_target: 'local',
  });

  ngOnInit(): void {
    if (!this.auth.isAuthenticated()) {
      return;
    }
    this.route.queryParamMap.subscribe((params) => {
      const tab = params.get('tab');
      if (
        tab === 'studio' ||
        tab === 'deploy' ||
        tab === 'hyper' ||
        tab === 'guardrails' ||
        tab === 'audit' ||
        tab === 'apis'
      ) {
        this.activeTab.set(tab);
        if (tab === 'audit') {
          this.loadAuditLogs();
        }
      }
    });
    this.loadAllConfigs();
  }

  ngOnDestroy(): void {
    this.stopMlPolling();
    this.stopDomainCamera();
  }

  loadAllConfigs(): void {
    this.api.getModelConfig().subscribe({
      next: (cfg) => this.modelConfig.set(cfg),
      error: (err) => this.errorMessage.set(err?.error?.detail || 'Failed to load model config.'),
    });
    this.api.getHyperparameters().subscribe({
      next: (hp) => this.hyperparameters.set(hp),
    });
    this.api.getGuardrails().subscribe({
      next: (g) => this.guardrails.set(g),
    });
    this.loadAuditLogs();
    this.refreshMlStatus();
  }

  loadAuditLogs(): void {
    this.api.getAuditLogs(40, 0).subscribe({
      next: (res) => this.auditLogs.set(res.items),
    });
  }

  refreshMlStatus(): void {
    this.api.getMlStudioStatus().subscribe({
      next: (res) => {
        this.mlStatus.set(res);
        if (res.job.status === 'running') {
          this.startMlPolling();
        } else {
          this.stopMlPolling();
        }
      },
      error: () => {
        this.mlStatus.set(null);
      },
    });
  }

  applyDomainPreset(preset: string): void {
    const current = this.domainTrainParams();
    if (preset === 'society_parking') {
      this.domainTrainParams.set({
        ...current,
        domain_preset: preset,
        degrees: 18,
        mosaic: 0.8,
        lr0: 0.002,
        freeze: 0,
      });
    } else if (preset === 'indian_rto_angled') {
      this.domainTrainParams.set({
        ...current,
        domain_preset: preset,
        degrees: 22,
        mosaic: 0.85,
        lr0: 0.002,
        freeze: 0,
      });
    } else if (preset === 'handwritten_stickers') {
      this.domainTrainParams.set({
        ...current,
        domain_preset: preset,
        degrees: 28,
        mosaic: 0.9,
        lr0: 0.0015,
        freeze: 4,
      });
    } else if (preset === 'low_light_blur') {
      this.domainTrainParams.set({
        ...current,
        domain_preset: preset,
        degrees: 15,
        mosaic: 0.7,
        lr0: 0.0025,
        freeze: 2,
      });
    }
  }

  async startDomainCamera(): Promise<void> {
    this.clearAlerts();
    if (!navigator.mediaDevices?.getUserMedia) {
      this.errorMessage.set('Camera API unavailable. Open portal on HTTPS or use Photo/Handwritten upload.');
      return;
    }
    try {
      this.domainCamStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      this.domainCameraActive.set(true);
      setTimeout(() => {
        const v = this.domainVideoRef?.nativeElement;
        if (v && this.domainCamStream) {
          v.srcObject = this.domainCamStream;
          v.play().catch(() => undefined);
        }
      }, 30);
    } catch (err) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Unable to access camera.');
    }
  }

  stopDomainCamera(): void {
    this.domainCameraActive.set(false);
    if (this.domainCamStream) {
      this.domainCamStream.getTracks().forEach((t) => t.stop());
      this.domainCamStream = null;
    }
  }

  snapDomainCameraSample(): void {
    const v = this.domainVideoRef?.nativeElement;
    if (!v || v.videoWidth === 0) return;
    const canvas = document.createElement('canvas');
    canvas.width = v.videoWidth;
    canvas.height = v.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(v, 0, 0, v.videoWidth, v.videoHeight);

    this.isUploadingSample.set(true);
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          this.isUploadingSample.set(false);
          return;
        }
        this.api
          .uploadDomainImageSample(
            blob,
            this.domainTrainParams().domain_preset,
            'camera',
            this.domainPlateHint(),
            this.domainSampleSplit()
          )
          .subscribe({
            next: (res) => {
              this.isUploadingSample.set(false);
              this.toastMessage.set(
                `Added camera sample ${res.filename} to ${res.split} (auto-bbox: ${res.auto_detected_bbox}).`
              );
              this.refreshMlStatus();
            },
            error: (err) => {
              this.isUploadingSample.set(false);
              this.errorMessage.set(err?.error?.detail || 'Failed to save camera sample.');
            },
          });
      },
      'image/jpeg',
      0.9
    );
  }

  onDomainImageFilesSelected(
    event: Event,
    mode: 'photo' | 'handwritten' | 'camera'
  ): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files || []);
    if (!files.length) return;

    this.clearAlerts();
    this.isUploadingSample.set(true);
    let completed = 0;
    let added = 0;

    for (const file of files) {
      this.api
        .uploadDomainImageSample(
          file,
          this.domainTrainParams().domain_preset,
          mode,
          this.domainPlateHint(),
          this.domainSampleSplit()
        )
        .subscribe({
          next: () => {
            completed++;
            added++;
            if (completed === files.length) {
              this.isUploadingSample.set(false);
              this.toastMessage.set(
                `Uploaded ${added} ${mode} sample(s) into ${this.domainTrainParams().domain_preset}.`
              );
              this.refreshMlStatus();
            }
          },
          error: (err) => {
            completed++;
            this.errorMessage.set(err?.error?.detail || 'Sample upload failed.');
            if (completed === files.length) {
              this.isUploadingSample.set(false);
            }
          },
        });
    }
    input.value = '';
  }

  onDomainVideoSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    this.clearAlerts();
    this.isUploadingSample.set(true);
    this.api
      .uploadDomainVideoSample(file, this.domainTrainParams().domain_preset, 15, 20)
      .subscribe({
        next: (res) => {
          this.isUploadingSample.set(false);
          this.toastMessage.set(
            `Extracted ${res.frames_extracted} training frames from video into ${res.preset}.`
          );
          this.refreshMlStatus();
        },
        error: (err) => {
          this.isUploadingSample.set(false);
          this.errorMessage.set(err?.error?.detail || 'Video frame extraction failed.');
        },
      });
    input.value = '';
  }

  domainSampleCountForPreset(): number {
    const map = this.mlStatus()?.dataset?.domain_samples || {};
    return map[this.domainTrainParams().domain_preset] || 0;
  }

  get isCloudStandalone(): boolean {
    return this.api.useCloudStandalone;
  }

  prepareDataset(): void {
    this.clearAlerts();
    this.api.prepareDatasetFromAdmin().subscribe({
      next: (res) => {
        this.toastMessage.set(`Dataset task '${res.task}' started.`);
        this.refreshMlStatus();
        this.startMlPolling();
      },
      error: (err) => this.errorMessage.set(err?.error?.detail || 'Dataset task failed to start.'),
    });
  }

  trainBaseModel(): void {
    this.clearAlerts();
    this.api.trainBaseModelFromAdmin(this.baseTrainParams()).subscribe({
      next: (res) => {
        this.toastMessage.set(`Base model training '${res.task}' started.`);
        this.refreshMlStatus();
        this.startMlPolling();
      },
      error: (err) => this.errorMessage.set(err?.error?.detail || 'Base training failed to start.'),
    });
  }

  finetuneDomainModel(): void {
    this.clearAlerts();
    this.api.finetuneDomainFromAdmin(this.domainTrainParams()).subscribe({
      next: (res) => {
        this.toastMessage.set(`Domain-specific fine-tuning '${res.task}' started.`);
        this.refreshMlStatus();
        this.startMlPolling();
      },
      error: (err) => this.errorMessage.set(err?.error?.detail || 'Domain fine-tuning failed to start.'),
    });
  }

  convertModel(): void {
    this.clearAlerts();
    this.api.convertModelFromAdmin(this.convertParams()).subscribe({
      next: (res) => {
        this.toastMessage.set(`Model conversion '${res.task}' started.`);
        this.refreshMlStatus();
        this.startMlPolling();
      },
      error: (err) => this.errorMessage.set(err?.error?.detail || 'Model conversion failed to start.'),
    });
  }

  downloadModelZip(modelType: ModelDownloadType): void {
    this.clearAlerts();
    this.downloadingModel.set(modelType);
    this.api.downloadModelZip(modelType).subscribe({
      next: (res) => {
        this.downloadingModel.set(null);
        const blob = res.body;
        if (!blob) {
          this.errorMessage.set('Empty download response received.');
          return;
        }
        const filename =
          this.extractDownloadFilename(res.headers.get('Content-Disposition')) ||
          (modelType === 'all' ? 'anpr-all-models.zip' : `anpr-${modelType}-model.zip`);
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        this.toastMessage.set(`Downloaded ${filename}.`);
        this.loadAuditLogs();
      },
      error: async (err) => {
        this.downloadingModel.set(null);
        let detail = err?.error?.detail;
        if (!detail && err?.error instanceof Blob) {
          try {
            const parsed = JSON.parse(await err.error.text());
            detail = parsed?.detail;
          } catch {
            detail = undefined;
          }
        }
        this.errorMessage.set(detail || `Failed to download ${modelType} model ZIP.`);
      },
    });
  }

  hasAnyDownloadableModel(): boolean {
    const models = this.mlStatus()?.models;
    if (!models) return false;
    return (
      models.base_model.exists ||
      models.custom_domain_model.exists ||
      models.onnx_artifact.exists ||
      models.gguf_artifacts.length > 0
    );
  }

  formatBytes(bytes?: number): string {
    if (!bytes || bytes <= 0) return '—';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  private extractDownloadFilename(contentDisposition: string | null): string | null {
    if (!contentDisposition) return null;
    const match = /filename\*?=(?:UTF-8''|")?([^";\n]+)"?/i.exec(contentDisposition);
    return match?.[1]?.trim() || null;
  }

  saveModelConfig(): void {
    this.clearAlerts();
    this.api.updateModelConfig(this.modelConfig()).subscribe({
      next: (res) => {
        this.modelConfig.set(res);
        this.toastMessage.set('Deployment & model configuration saved and hot-reloaded.');
        this.loadAuditLogs();
      },
      error: (err) => this.errorMessage.set(err?.error?.detail || 'Failed to save model config.'),
    });
  }

  triggerHotReload(): void {
    this.clearAlerts();
    this.api.triggerHotReload().subscribe({
      next: (res) => {
        this.toastMessage.set(
          `Hot reload complete (ONNX loaded: ${res.onnx_model_loaded ? 'YES' : 'NO'}).`
        );
        this.loadAuditLogs();
      },
      error: (err) => this.errorMessage.set(err?.error?.detail || 'Hot reload failed.'),
    });
  }

  saveHyperparameters(): void {
    this.clearAlerts();
    this.api.updateHyperparameters(this.hyperparameters()).subscribe({
      next: (res) => {
        this.hyperparameters.set(res);
        this.toastMessage.set('Hyperparameters saved & applied live.');
        this.loadAuditLogs();
      },
      error: (err) => this.errorMessage.set(err?.error?.detail || 'Failed to save hyperparameters.'),
    });
  }

  saveGuardrails(): void {
    this.clearAlerts();
    this.api.updateGuardrails(this.guardrails()).subscribe({
      next: (res) => {
        this.guardrails.set(res);
        this.toastMessage.set('Guardrails updated & active immediately.');
        this.loadAuditLogs();
      },
      error: (err) => this.errorMessage.set(err?.error?.detail || 'Failed to save guardrails.'),
    });
  }

  registerAdminMobile(): void {
    this.clearAlerts();
    this.api.upsertAdminUser(this.newAdminMobile(), this.newAdminName()).subscribe({
      next: (user) => {
        this.toastMessage.set(`Admin mobile ${user.mobile_number} (${user.full_name}) authorized.`);
        this.newAdminMobile.set('');
        this.newAdminName.set('');
        this.loadAuditLogs();
      },
      error: (err) =>
        this.errorMessage.set(err?.error?.detail || 'Failed to register admin mobile.'),
    });
  }

  private startMlPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      this.api.getMlStudioStatus().subscribe({
        next: (res) => {
          this.mlStatus.set(res);
          if (res.job.status !== 'running') {
            this.stopMlPolling();
            this.loadAuditLogs();
          }
        },
        error: () => this.stopMlPolling(),
      });
    }, 2500);
  }

  private stopMlPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private clearAlerts(): void {
    this.toastMessage.set(null);
    this.errorMessage.set(null);
  }
}
