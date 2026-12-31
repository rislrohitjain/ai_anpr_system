import { CommonModule, DatePipe } from '@angular/common';
import { Component, HostListener, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import {
  DashboardStatsResponse,
  DetectedPlateRecord,
} from '../../core/models/anpr.models';
import { AnprApiService } from '../../core/services/anpr-api.service';
import { AuthService } from '../../core/services/auth.service';

@Component({
  selector: 'app-detections-feed',
  standalone: true,
  imports: [CommonModule, FormsModule, DatePipe, RouterLink],
  templateUrl: './detections-feed.component.html',
  styleUrl: './detections-feed.component.scss',
})
export class DetectionsFeedComponent implements OnInit, OnDestroy {
  private readonly api = inject(AnprApiService);
  readonly auth = inject(AuthService);
  private readonly route = inject(ActivatedRoute);
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  readonly plates = signal<DetectedPlateRecord[]>([]);
  readonly totalCount = signal(0);
  readonly stats = signal<DashboardStatsResponse | null>(null);
  readonly search = signal('');
  readonly inputType = signal('');
  readonly guardrailStatus = signal('');
  readonly autoRefresh = signal(true);
  readonly isLoading = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly selectedImagePlate = signal<DetectedPlateRecord | null>(null);
  readonly imageLoadError = signal(false);

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.selectedImagePlate()) {
      this.closeImagePopup();
    }
  }

  ngOnInit(): void {
    this.route.queryParamMap.subscribe((params) => {
      const t = params.get('type') || '';
      if (['', 'camera', 'image', 'handwritten', 'video'].includes(t)) {
        this.inputType.set(t);
      }
      const g = (params.get('guardrail') || params.get('guardrail_status') || '').toUpperCase();
      if (
        ['', 'PASSED', 'FLAGGED', 'FLAGGED_FORMAT', 'FLAGGED_LOW_CONF', 'FLAGGED_FORMAT_LOW_CONF'].includes(g)
      ) {
        this.guardrailStatus.set(g);
      }
      this.loadAll();
    });
    this.syncAutoRefresh();
  }

  ngOnDestroy(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
    }
  }

  loadAll(): void {
    this.isLoading.set(true);
    this.errorMessage.set(null);

    this.api.getDashboardStats().subscribe({
      next: (s) => this.stats.set(s),
      error: () => {
        // handled by plates error if API down
      },
    });

    this.api
      .getPlates(this.search(), this.inputType(), 50, 0, this.guardrailStatus())
      .subscribe({
      next: (res) => {
        this.plates.set(res.items);
        this.totalCount.set(res.total_count);
        this.isLoading.set(false);
      },
      error: (err) => {
        this.isLoading.set(false);
        this.errorMessage.set(err?.error?.detail || 'Failed to load detections feed.');
      },
    });
  }

  onSearchChange(val: string): void {
    this.search.set(val);
    this.loadAll();
  }

  onTypeChange(val: string): void {
    this.inputType.set(val);
    this.loadAll();
  }

  onGuardrailChange(val: string): void {
    this.guardrailStatus.set(val);
    this.loadAll();
  }

  toggleFlaggedQuickFilter(): void {
    this.guardrailStatus.set(this.guardrailStatus() === 'FLAGGED' ? '' : 'FLAGGED');
    this.loadAll();
  }

  clearFilters(): void {
    this.search.set('');
    this.inputType.set('');
    this.guardrailStatus.set('');
    this.loadAll();
  }

  toggleAutoRefresh(enabled: boolean): void {
    this.autoRefresh.set(enabled);
    this.syncAutoRefresh();
  }

  deleteRecord(id: number): void {
    this.api.deletePlate(id).subscribe({
      next: () => {
        if (this.selectedImagePlate()?.id === id) {
          this.closeImagePopup();
        }
        this.loadAll();
      },
      error: (err) => this.errorMessage.set(err?.error?.detail || 'Delete failed.'),
    });
  }

  resolvePlateImageUrl(plate: DetectedPlateRecord): string | null {
    return this.api.getPlateImageUrl(plate);
  }

  openImagePopup(plate: DetectedPlateRecord): void {
    if (!this.resolvePlateImageUrl(plate)) return;
    this.imageLoadError.set(false);
    this.selectedImagePlate.set(plate);
  }

  closeImagePopup(): void {
    this.selectedImagePlate.set(null);
    this.imageLoadError.set(false);
  }

  private syncAutoRefresh(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.autoRefresh()) {
      this.refreshTimer = setInterval(() => this.loadAll(), 5000);
    }
  }
}
