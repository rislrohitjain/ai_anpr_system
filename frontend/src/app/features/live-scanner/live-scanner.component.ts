import { CommonModule } from '@angular/common';
import {
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { PlateDetectionItem } from '../../core/models/anpr.models';
import { AnprApiService } from '../../core/services/anpr-api.service';

@Component({
  selector: 'app-live-scanner',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './live-scanner.component.html',
  styleUrl: './live-scanner.component.scss',
})
export class LiveScannerComponent implements OnDestroy {
  private readonly api = inject(AnprApiService);

  @ViewChild('videoEl') videoRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('overlayEl') overlayRef?: ElementRef<HTMLCanvasElement>;

  private stream: MediaStream | null = null;
  private ws: WebSocket | null = null;
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private captureCanvas: HTMLCanvasElement | null = null;
  private inFlight = false;

  readonly isScanning = signal(false);
  readonly facingMode = signal<'environment' | 'user'>('environment');
  readonly torchSupported = signal(false);
  readonly torchEnabled = signal(false);
  readonly transportMode = signal<'websocket' | 'http-fallback' | 'idle'>('idle');
  readonly cameraSource = signal('mobile-rear-cam');
  readonly intervalMs = signal(700);
  readonly saveDetections = signal(true);
  readonly lastLatencyMs = signal<number | null>(null);
  readonly errorMessage = signal<string | null>(null);
  readonly httpsUrlHint = signal<string | null>(
    typeof window !== 'undefined' && !window.isSecureContext
      ? `https://${this.api.host}:7003`
      : null
  );
  readonly detections = signal<PlateDetectionItem[]>([]);
  readonly notes = signal<string[]>([]);

  async startScanner(): Promise<void> {
    this.errorMessage.set(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      this.errorMessage.set(
        `Camera API unavailable on insecure HTTP. Open ${this.httpsUrlHint() || 'HTTPS'} or use Native Camera Capture below.`
      );
      return;
    }

    try {
      await this.openCamera();
      this.isScanning.set(true);
      this.connectWebSocket();
      this.startFrameLoop();
    } catch (err) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Unable to access device camera.'
      );
      this.stopScanner();
    }
  }

  stopScanner(): void {
    this.isScanning.set(false);
    this.transportMode.set('idle');
    if (this.frameTimer) {
      clearInterval(this.frameTimer);
      this.frameTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.torchSupported.set(false);
    this.torchEnabled.set(false);
    this.clearOverlay();
  }

  async toggleCameraFacing(): Promise<void> {
    const next = this.facingMode() === 'environment' ? 'user' : 'environment';
    this.facingMode.set(next);
    this.cameraSource.set(next === 'environment' ? 'mobile-rear-cam' : 'mobile-front-cam');
    if (this.isScanning()) {
      await this.openCamera();
    }
  }

  async toggleTorch(): Promise<void> {
    if (!this.stream) return;
    const track = this.stream.getVideoTracks()[0];
    if (!track) return;
    const next = !this.torchEnabled();
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      this.torchEnabled.set(next);
    } catch {
      this.torchSupported.set(false);
    }
  }

  captureSingleFrame(): void {
    this.dispatchFrame(true);
  }

  onFallbackPhotoSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    this.errorMessage.set(null);
    this.api.detectImage(file, this.cameraSource(), 'camera').subscribe({
      next: (res) => {
        this.detections.set(res.detections);
        this.lastLatencyMs.set(res.latency_ms);
        this.notes.set(res.notes);
      },
      error: (err) => {
        this.errorMessage.set(err?.error?.detail || 'Camera photo detection failed.');
      },
    });
    input.value = '';
  }

  onIntervalChange(val: number): void {
    this.intervalMs.set(Number(val));
    if (this.isScanning()) {
      this.startFrameLoop();
    }
  }

  private async openCamera(): Promise<void> {
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }

    this.stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: this.facingMode() },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });

    const track = this.stream.getVideoTracks()[0];
    if (track && typeof track.getCapabilities === 'function') {
      const caps = track.getCapabilities() as MediaTrackCapabilities & { torch?: boolean };
      this.torchSupported.set(Boolean(caps?.torch));
    }

    const video = this.videoRef?.nativeElement;
    if (video) {
      video.srcObject = this.stream;
      await video.play();
    }
  }

  private connectWebSocket(): void {
    if (!this.api.supportsWebSocket) {
      this.transportMode.set('http-fallback');
      return;
    }
    try {
      const socket = new WebSocket(this.api.wsUrl);
      socket.onopen = () => {
        this.transportMode.set('websocket');
      };
      socket.onmessage = (event) => {
        this.inFlight = false;
        try {
          const payload = JSON.parse(event.data);
          if (payload.type === 'error') {
            this.errorMessage.set(payload.detail || 'WebSocket inference error');
            return;
          }
          if (payload.type === 'detections') {
            this.handleDetectionResult(
              payload.detections || [],
              payload.latency_ms ?? null,
              payload.frame_width || 0,
              payload.frame_height || 0,
              payload.notes || []
            );
          }
        } catch {
          // ignore malformed frames
        }
      };
      socket.onerror = () => {
        if (this.isScanning()) {
          this.transportMode.set('http-fallback');
        }
      };
      socket.onclose = () => {
        if (this.isScanning()) {
          this.transportMode.set('http-fallback');
        }
      };
      this.ws = socket;
    } catch {
      this.transportMode.set('http-fallback');
    }
  }

  private startFrameLoop(): void {
    if (this.frameTimer) {
      clearInterval(this.frameTimer);
    }
    this.frameTimer = setInterval(() => {
      if (this.isScanning() && !this.inFlight) {
        this.dispatchFrame(false);
      }
    }, this.intervalMs());
  }

  private dispatchFrame(forceHttpSave: boolean): void {
    const video = this.videoRef?.nativeElement;
    if (!video || video.readyState < 2 || video.videoWidth === 0) {
      return;
    }

    if (!this.captureCanvas) {
      this.captureCanvas = document.createElement('canvas');
    }
    this.captureCanvas.width = video.videoWidth;
    this.captureCanvas.height = video.videoHeight;
    const ctx = this.captureCanvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, video.videoWidth, video.videoHeight);

    const dataUrl = this.captureCanvas.toDataURL('image/jpeg', 0.82);
    const shouldSave = forceHttpSave || this.saveDetections();

    if (!forceHttpSave && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.inFlight = true;
      this.transportMode.set('websocket');
      this.ws.send(
        JSON.stringify({
          frame: dataUrl,
          camera_source: this.cameraSource(),
          save: shouldSave,
        })
      );
      return;
    }

    this.inFlight = true;
    this.transportMode.set('http-fallback');
    this.api.processFrameBase64(dataUrl, this.cameraSource(), shouldSave).subscribe({
      next: (res) => {
        this.inFlight = false;
        this.handleDetectionResult(
          res.detections,
          res.latency_ms,
          res.frame_width,
          res.frame_height,
          res.notes
        );
      },
      error: (err) => {
        this.inFlight = false;
        this.errorMessage.set(err?.error?.detail || 'Frame processing failed.');
      },
    });
  }

  private handleDetectionResult(
    items: PlateDetectionItem[],
    latencyMs: number | null,
    frameWidth: number,
    frameHeight: number,
    notes: string[]
  ): void {
    this.detections.set(items);
    this.lastLatencyMs.set(latencyMs);
    this.notes.set(notes);
    this.drawOverlay(items, frameWidth, frameHeight);
  }

  private drawOverlay(items: PlateDetectionItem[], frameW: number, frameH: number): void {
    const canvas = this.overlayRef?.nativeElement;
    const video = this.videoRef?.nativeElement;
    if (!canvas || !video) return;

    const width = video.clientWidth || frameW || 640;
    const height = video.clientHeight || frameH || 360;
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);

    if (!frameW || !frameH) return;
    const scaleX = width / frameW;
    const scaleY = height / frameH;

    for (const det of items) {
      const x1 = det.bbox.x1 * scaleX;
      const y1 = det.bbox.y1 * scaleY;
      const w = (det.bbox.x2 - det.bbox.x1) * scaleX;
      const h = (det.bbox.y2 - det.bbox.y1) * scaleY;

      ctx.strokeStyle = det.is_flagged ? '#f59e0b' : '#10b981';
      ctx.lineWidth = 3;
      ctx.strokeRect(x1, y1, w, h);

      const label = `${det.plate_number} ${(det.confidence * 100).toFixed(0)}%`;
      ctx.font = 'bold 13px JetBrains Mono, monospace';
      const textW = ctx.measureText(label).width + 14;
      const labelY = Math.max(22, y1);
      ctx.fillStyle = det.is_flagged ? '#f59e0b' : '#10b981';
      ctx.fillRect(x1, labelY - 22, textW, 22);
      ctx.fillStyle = '#03151e';
      ctx.fillText(label, x1 + 7, labelY - 6);
    }
  }

  private clearOverlay(): void {
    const canvas = this.overlayRef?.nativeElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
  }

  ngOnDestroy(): void {
    this.stopScanner();
  }
}
