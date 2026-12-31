import { CommonModule } from '@angular/common';
import { Component, HostListener, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { HealthResponse } from './core/models/anpr.models';
import { AnprApiService } from './core/services/anpr-api.service';
import { AuthService } from './core/services/auth.service';
import { GuideModalService } from './core/services/guide-modal.service';
import { PortalGuideComponent } from './features/portal-guide/portal-guide.component';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterOutlet, RouterLink, RouterLinkActive, PortalGuideComponent],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App implements OnInit, OnDestroy {
  readonly api = inject(AnprApiService);
  readonly auth = inject(AuthService);
  readonly guideModal = inject(GuideModalService);
  private healthTimer: ReturnType<typeof setInterval> | null = null;

  readonly health = signal<HealthResponse | null>(null);
  readonly healthError = signal(false);
  readonly apiOriginInput = signal(this.api.activeApiOrigin);
  readonly showBackendBar = signal(false);

  readonly navItems = [
    { path: '/', label: 'Live Scan', shortLabel: 'Scan', icon: 'CAM', exact: true },
    { path: '/upload', label: 'Upload Media', shortLabel: 'Upload', icon: 'UP', exact: false },
    { path: '/plates', label: 'Detections Feed', shortLabel: 'Feed', icon: 'LOG', exact: false },
    { path: '/admin', label: 'AI Control', shortLabel: 'Admin', icon: 'CFG', exact: false },
  ];

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.guideModal.isOpen()) {
      this.guideModal.close();
    }
  }

  ngOnInit(): void {
    this.auth.restoreSession();
    this.refreshHealth();
    this.healthTimer = setInterval(() => this.refreshHealth(), 10000);
  }

  ngOnDestroy(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
    }
  }

  refreshHealth(): void {
    this.api.getHealth().subscribe({
      next: (res) => {
        this.health.set(res);
        this.healthError.set(false);
      },
      error: () => {
        this.healthError.set(true);
        if (this.api.isPublicHost && !this.api.useCloudStandalone) {
          this.showBackendBar.set(true);
        }
      },
    });
  }

  saveBackendOrigin(): void {
    this.api.setCustomApiOrigin(this.apiOriginInput());
    this.apiOriginInput.set(this.api.activeApiOrigin);
    this.refreshHealth();
  }
}
