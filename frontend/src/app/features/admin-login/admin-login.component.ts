import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { switchMap } from 'rxjs';
import { AnprApiService } from '../../core/services/anpr-api.service';
import { AuthService } from '../../core/services/auth.service';
import { GuideModalService } from '../../core/services/guide-modal.service';

interface ApiEndpointDoc {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'WS';
  path: string;
  category: 'Auth' | 'Inference & Plates' | 'Admin Config' | 'ML Studio';
  access: 'Public' | 'Admin Bearer';
  summary: string;
}

@Component({
  selector: 'app-admin-login',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './admin-login.component.html',
  styleUrl: './admin-login.component.scss',
})
export class AdminLoginComponent implements OnInit, OnDestroy {
  private readonly auth = inject(AuthService);
  readonly api = inject(AnprApiService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  readonly guideModal = inject(GuideModalService);

  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  private returnUrl = '/admin';

  readonly step = signal<'mobile' | 'otp'>('mobile');
  readonly mobileNumber = signal('9876543210');
  readonly otpCode = signal('');
  readonly devOtpHint = signal<string | null>(null);
  readonly expiresInSec = signal(0);
  readonly isSubmitting = signal(false);
  readonly statusMessage = signal<string | null>(null);
  readonly errorMessage = signal<string | null>(null);

  readonly endpointFilter = signal<'All' | ApiEndpointDoc['category']>('All');
  readonly showEndpointCatalog = signal(true);

  readonly sampleAccounts = [
    {
      label: 'Primary ANPR Admin',
      mobile: '9876543210',
      role: 'Full Model Studio, Guardrails & Audit Access',
    },
    {
      label: 'Shift Gate Supervisor',
      mobile: '9876501234',
      role: 'Operations, Guardrails & Plate Moderation',
    },
  ];

  readonly apiEndpoints: ApiEndpointDoc[] = [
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
    { method: 'GET', path: '/api/plates', category: 'Inference & Plates', access: 'Public', summary: 'List detected plates with search & type filters' },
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

  readonly filteredEndpoints = computed(() => {
    const f = this.endpointFilter();
    if (f === 'All') return this.apiEndpoints;
    return this.apiEndpoints.filter((e) => e.category === f);
  });

  ngOnInit(): void {
    const qp = this.route.snapshot.queryParamMap.get('returnUrl');
    if (qp) {
      this.returnUrl = qp;
    }
    if (this.auth.isAuthenticated()) {
      this.router.navigateByUrl(this.returnUrl);
    }
  }

  ngOnDestroy(): void {
    this.stopCountdown();
  }

  selectSampleAndSendOtp(mobile: string): void {
    this.mobileNumber.set(mobile);
    this.requestOtp();
  }

  instantSampleLogin(mobile: string): void {
    this.errorMessage.set(null);
    this.statusMessage.set('Requesting sample OTP and signing in...');
    this.isSubmitting.set(true);
    this.mobileNumber.set(mobile);

    this.auth
      .requestOtp(mobile)
      .pipe(
        switchMap((otpRes) => {
          const hint = otpRes.dev_otp_hint;
          if (!hint) {
            throw new Error('OTP preview disabled on server. Please enter OTP manually.');
          }
          return this.auth.verifyOtp(otpRes.mobile_number, hint);
        })
      )
      .subscribe({
        next: () => {
          this.isSubmitting.set(false);
          this.router.navigateByUrl(this.returnUrl);
        },
        error: (err) => {
          this.isSubmitting.set(false);
          this.errorMessage.set(
            err?.error?.detail || err?.message || 'Sample login failed.'
          );
        },
      });
  }

  requestOtp(): void {
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    this.isSubmitting.set(true);

    this.auth.requestOtp(this.mobileNumber()).subscribe({
      next: (res) => {
        this.isSubmitting.set(false);
        this.mobileNumber.set(res.mobile_number);
        this.devOtpHint.set(res.dev_otp_hint || null);
        this.statusMessage.set(res.message);
        this.step.set('otp');
        this.startCountdown(res.expires_in_sec);
      },
      error: (err) => {
        this.isSubmitting.set(false);
        this.errorMessage.set(err?.error?.detail || 'Unable to send OTP. Check mobile number.');
      },
    });
  }

  verifyOtp(): void {
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    this.isSubmitting.set(true);

    this.auth.verifyOtp(this.mobileNumber(), this.otpCode()).subscribe({
      next: () => {
        this.isSubmitting.set(false);
        this.stopCountdown();
        this.router.navigateByUrl(this.returnUrl);
      },
      error: (err) => {
        this.isSubmitting.set(false);
        this.errorMessage.set(err?.error?.detail || 'Invalid or expired OTP code.');
      },
    });
  }

  fillDevOtp(): void {
    const hint = this.devOtpHint();
    if (hint) {
      this.otpCode.set(hint);
    }
  }

  backToMobile(): void {
    this.step.set('mobile');
    this.otpCode.set('');
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    this.stopCountdown();
  }

  private startCountdown(seconds: number): void {
    this.stopCountdown();
    this.expiresInSec.set(seconds);
    this.countdownTimer = setInterval(() => {
      const next = this.expiresInSec() - 1;
      this.expiresInSec.set(Math.max(0, next));
      if (next <= 0) {
        this.stopCountdown();
      }
    }, 1000);
  }

  private stopCountdown(): void {
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
  }
}
