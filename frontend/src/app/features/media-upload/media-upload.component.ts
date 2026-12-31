import { CommonModule } from '@angular/common';
import {
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import {
  DetectImageResponse,
  PlateDetectionItem,
  VideoJobStatus,
} from '../../core/models/anpr.models';
import { AnprApiService } from '../../core/services/anpr-api.service';

@Component({
  selector: 'app-media-upload',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './media-upload.component.html',
  styleUrl: './media-upload.component.scss',
})
export class MediaUploadComponent implements OnInit, OnDestroy {
  private readonly api = inject(AnprApiService);
  private readonly route = inject(ActivatedRoute);
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  @ViewChild('previewImg') previewImgRef?: ElementRef<HTMLImageElement>;
  @ViewChild('previewCanvas') previewCanvasRef?: ElementRef<HTMLCanvasElement>;

  readonly mode = signal<'image' | 'handwritten' | 'video'>('image');
  readonly cameraSource = signal('mobile-upload');
  readonly selectedFile = signal<File | null>(null);
  readonly previewUrl = signal<string | null>(null);
  readonly isUploading = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly imageResult = signal<DetectImageResponse | null>(null);
  readonly videoJob = signal<VideoJobStatus | null>(null);

  ngOnInit(): void {
    this.route.queryParamMap.subscribe((params) => {
      const m = params.get('mode');
      if (m === 'image' || m === 'handwritten' || m === 'video') {
        if (this.mode() !== m) {
          this.setMode(m);
        }
      }
    });
  }

  setMode(next: 'image' | 'handwritten' | 'video'): void {
    this.mode.set(next);
    this.selectedFile.set(null);
    this.previewUrl.set(null);
    this.imageResult.set(null);
    this.videoJob.set(null);
    this.errorMessage.set(null);
    this.stopPolling();
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    this.selectedFile.set(file);
    this.imageResult.set(null);
    this.videoJob.set(null);
    this.errorMessage.set(null);

    if (this.mode() !== 'video') {
      const reader = new FileReader();
      reader.onload = () => this.previewUrl.set(String(reader.result || ''));
      reader.readAsDataURL(file);
    } else {
      this.previewUrl.set(null);
    }
  }

  submitUpload(): void {
    const file = this.selectedFile();
    if (!file) return;

    this.isUploading.set(true);
    this.errorMessage.set(null);

    if (this.mode() === 'video') {
      this.api.uploadVideo(file, this.cameraSource()).subscribe({
        next: (res) => {
          this.isUploading.set(false);
          this.videoJob.set({
            job_id: res.job_id,
            filename: res.filename,
            status: res.status,
            total_frames: 0,
            processed_frames: 0,
            detections_saved: 0,
            unique_plates: [],
          });
          this.startJobPolling(res.job_id);
        },
        error: (err) => {
          this.isUploading.set(false);
          this.errorMessage.set(err?.error?.detail || 'Video upload failed.');
        },
      });
      return;
    }

    this.api.detectImage(file, this.cameraSource(), this.mode()).subscribe({
      next: (res) => {
        this.isUploading.set(false);
        this.imageResult.set(res);
        setTimeout(() => this.drawPreviewBoxes(res.detections, res.frame_width, res.frame_height), 40);
      },
      error: (err) => {
        this.isUploading.set(false);
        this.errorMessage.set(err?.error?.detail || 'Plate detection failed.');
      },
    });
  }

  onPreviewLoaded(): void {
    const res = this.imageResult();
    if (res) {
      this.drawPreviewBoxes(res.detections, res.frame_width, res.frame_height);
    }
  }

  private drawPreviewBoxes(items: PlateDetectionItem[], frameW: number, frameH: number): void {
    const img = this.previewImgRef?.nativeElement;
    const canvas = this.previewCanvasRef?.nativeElement;
    if (!img || !canvas || !frameW || !frameH) return;

    const width = img.clientWidth;
    const height = img.clientHeight;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);

    const sx = width / frameW;
    const sy = height / frameH;
    for (const det of items) {
      const x = det.bbox.x1 * sx;
      const y = det.bbox.y1 * sy;
      const w = (det.bbox.x2 - det.bbox.x1) * sx;
      const h = (det.bbox.y2 - det.bbox.y1) * sy;
      ctx.strokeStyle = det.is_flagged ? '#f59e0b' : '#10b981';
      ctx.lineWidth = 3;
      ctx.strokeRect(x, y, w, h);

      const label = `${det.plate_number} ${(det.confidence * 100).toFixed(0)}%`;
      ctx.font = 'bold 13px JetBrains Mono, monospace';
      const tw = ctx.measureText(label).width + 12;
      const ly = Math.max(22, y);
      ctx.fillStyle = det.is_flagged ? '#f59e0b' : '#10b981';
      ctx.fillRect(x, ly - 22, tw, 22);
      ctx.fillStyle = '#03151e';
      ctx.fillText(label, x + 6, ly - 6);
    }
  }

  private startJobPolling(jobId: string): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      this.api.getVideoJobStatus(jobId).subscribe({
        next: (status) => {
          this.videoJob.set(status);
          if (status.status === 'completed' || status.status === 'failed') {
            this.stopPolling();
          }
        },
        error: () => this.stopPolling(),
      });
    }, 1200);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  ngOnDestroy(): void {
    this.stopPolling();
  }
}
