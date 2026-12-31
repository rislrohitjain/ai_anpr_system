import { CommonModule } from '@angular/common';
import { Component, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

type FlowCategory = 'all' | 'live' | 'upload' | 'handwritten' | 'admin';

interface FlowStep {
  step: string;
  title: string;
  subtitle: string;
  badge: string;
  tone: 'primary' | 'info' | 'success' | 'warning';
}

interface FlowDiagramSpec {
  id: Exclude<FlowCategory, 'all'>;
  number: string;
  title: string;
  summary: string;
  route: string;
  queryParams?: Record<string, string>;
  ctaLabel: string;
  cardClass: string;
  steps: FlowStep[];
  branches: { label: string; detail: string }[];
}

@Component({
  selector: 'app-flow-diagrams',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './flow-diagrams.component.html',
  styleUrl: './flow-diagrams.component.scss',
})
export class FlowDiagramsComponent {
  readonly selectedFilter = signal<FlowCategory>('all');
  readonly activeDetail = signal<string | null>(null);

  readonly diagrams: FlowDiagramSpec[] = [
    {
      id: 'live',
      number: '01',
      title: 'Live Video / Real-Time Camera Flow',
      summary: 'Streams mobile or desktop rear camera frames over WSS (:7004) with automatic HTTPS (:7002) fallback.',
      route: '/',
      ctaLabel: 'Open Live Scanner',
      cardClass: 'card-primary',
      steps: [
        { step: '1', title: 'Browser Camera', subtitle: 'getUserMedia (HTTPS, rear cam)', badge: 'UI :7003', tone: 'primary' },
        { step: '2', title: 'Frame Capture', subtitle: 'Canvas JPEG @ 350-1200ms', badge: 'WS / HTTP', tone: 'info' },
        { step: '3', title: 'WS Worker', subtitle: 'wss://.../ws/live-scan', badge: 'PORT :7004', tone: 'info' },
        { step: '4', title: 'ONNX + EasyOCR', subtitle: 'plate_detector.onnx + CRAFT fallback', badge: 'LOCAL AI', tone: 'success' },
        { step: '5', title: 'Guardrails & Dedupe', subtitle: 'Regex, length, window check', badge: 'RULES', tone: 'warning' },
        { step: '6', title: 'PostgreSQL SP & UI', subtitle: 'sp_insert_detected_plate + BBox', badge: 'SAVED', tone: 'success' },
      ],
      branches: [
        { label: 'Fallback Transport', detail: 'If WSS :7004 is unavailable, LiveScanner switches automatically to POST https://<ip>:7002/api/process-frame.' },
        { label: 'Duplicate Window', detail: 'Repeated sightings of the same plate within dedupe_window_sec are returned on screen as DUPLICATE_SUPPRESSED without spamming the DB.' },
      ],
    },
    {
      id: 'upload',
      number: '02',
      title: 'Upload Video & Photo Image Flow',
      summary: 'Processes uploaded photos via synchronous async-thread inference and MP4/WebM/MOV videos via background frame skipping.',
      route: '/upload',
      queryParams: { mode: 'image' },
      ctaLabel: 'Open Upload Media',
      cardClass: 'card-info',
      steps: [
        { step: '1', title: 'Media Picker', subtitle: 'Photo file, rear snap, or video', badge: 'UPLOAD', tone: 'primary' },
        { step: '2', title: 'Upload Guardrails', subtitle: 'MIME + max_upload_size_mb + rate limit', badge: 'PORT :7002', tone: 'warning' },
        { step: '3', title: 'Async Dispatch', subtitle: 'Photo -> infer | Video -> aiofiles + bg task', badge: 'ASYNCIO', tone: 'info' },
        { step: '4', title: 'Frame Sampling', subtitle: 'Video skips every frame_skip frames', badge: 'OPENCV', tone: 'info' },
        { step: '5', title: 'ONNX + OCR Read', subtitle: 'Multi-line Indian plate sorting + bbox', badge: 'LOCAL AI', tone: 'success' },
        { step: '6', title: 'SP Persist & Poll', subtitle: 'sp_insert_detected_plate + /video-jobs/{id}', badge: 'FEED', tone: 'success' },
      ],
      branches: [
        { label: 'Photo Route', detail: 'POST /api/detect-image returns detected plate badges, confidence %, and draws bounding boxes over the preview image.' },
        { label: 'Video Route', detail: 'POST /api/upload-video returns a job_id immediately; the UI polls GET /api/video-jobs/{job_id} every 1.2s for unique plates.' },
      ],
    },
    {
      id: 'handwritten',
      number: '03',
      title: 'Handwritten / Temporary & Sticker Plate Flow',
      summary: 'Specialized deskewing, CLAHE contrast enhancement, local OCR fallback, and Society Parking domain fine-tuning.',
      route: '/upload',
      queryParams: { mode: 'handwritten' },
      ctaLabel: 'Test Handwritten Upload',
      cardClass: 'card-warning',
      steps: [
        { step: '1', title: 'Handwritten Capture', subtitle: 'input_type = handwritten / society sticker', badge: 'CAPTURE', tone: 'primary' },
        { step: '2', title: 'Deskew & CLAHE', subtitle: 'minAreaRect tilt fix + contrast boost', badge: 'OPENCV', tone: 'info' },
        { step: '3', title: 'ONNX / OCR Proposal', subtitle: 'ONNX crop or EasyOCR region grouping', badge: 'FALLBACK', tone: 'success' },
        { step: '4', title: 'Optional Local GGUF', subtitle: 'Localhost Ollama refinement (if enabled)', badge: 'LOCAL LLM', tone: 'info' },
        { step: '5', title: 'Guardrail Flagging', subtitle: 'FLAGGED_LOW_CONF / FLAGGED_FORMAT', badge: 'AUDIT', tone: 'warning' },
        { step: '6', title: 'Domain Fine-Tuning', subtitle: 'Add sample in Model Studio -> re-export ONNX', badge: 'TRAIN', tone: 'success' },
      ],
      branches: [
        { label: 'No Cloud VLM Rule', detail: 'Even when local_llm_enabled is on, inference.py strictly verifies localhost/private IP Ollama endpoints only.' },
        { label: 'Society Parking Feedback Loop', detail: 'Admins can upload handwritten visitor slips in AI Control -> Model Studio -> Society Parking System to fine-tune weights.' },
      ],
    },
    {
      id: 'admin',
      number: '04',
      title: 'Admin Mobile OTP, Model Studio & Hot-Reload Flow',
      summary: 'Passwordless Mobile + 6-digit OTP authentication unlocking Model Training, ONNX/GGUF export, Guardrails, and Audit Logs.',
      route: '/login',
      ctaLabel: 'Open Admin Login',
      cardClass: 'card-success',
      steps: [
        { step: '1', title: 'Mobile + OTP', subtitle: 'POST /api/auth/request-otp -> verify-otp', badge: 'POSTGRES SP', tone: 'primary' },
        { step: '2', title: 'Bearer Session', subtitle: '24h token validated via sp_validate_admin_session', badge: 'AUTH', tone: 'info' },
        { step: '3', title: 'Dataset & Samples', subtitle: 'HuggingFace VOC->YOLO or Cam/Video/Photo', badge: 'DATASET', tone: 'info' },
        { step: '4', title: 'Base & Domain Train', subtitle: 'train_base.py -> finetune.py (Society/RTO)', badge: 'PYTORCH', tone: 'warning' },
        { step: '5', title: 'ONNX / GGUF Export', subtitle: 'export_onnx.py / export_gguf.py + ZIP download', badge: 'ARTIFACTS', tone: 'success' },
        { step: '6', title: 'Hot-Reload Runtime', subtitle: 'POST /api/admin/reload updates :7002 & :7004', badge: 'ZERO DOWNTIME', tone: 'success' },
      ],
      branches: [
        { label: 'Guest Safety', detail: 'Unauthenticated guests receive 401 on /api/admin/* and DELETE /api/plates/{id}, while Scan/Upload/Feed remain open.' },
        { label: 'Audit Trail', detail: 'Every OTP login, plate deletion, model config update, guardrail change, and ML job writes to audit_logs via sp_log_audit.' },
      ],
    },
  ];

  visibleDiagrams(): FlowDiagramSpec[] {
    const f = this.selectedFilter();
    return f === 'all' ? this.diagrams : this.diagrams.filter((d) => d.id === f);
  }

  toggleDetail(key: string): void {
    this.activeDetail.set(this.activeDetail() === key ? null : key);
  }
}
