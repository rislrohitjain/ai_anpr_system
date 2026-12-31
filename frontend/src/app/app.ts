import { CommonModule } from '@angular/common';
import {
  Component,
  HostListener,
  OnDestroy,
  OnInit,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { HealthResponse } from './core/models/anpr.models';
import { AnprApiService } from './core/services/anpr-api.service';
import { AuthService } from './core/services/auth.service';
import { GuideModalService } from './core/services/guide-modal.service';
import { PortalGuideComponent } from './features/portal-guide/portal-guide.component';

interface SubMenuItem {
  label: string;
  path?: string;
  queryParams?: Record<string, string>;
  externalHref?: string;
  action?: 'guide-en' | 'guide-hi';
}

interface NavMenuGroup {
  id: string;
  label: string;
  icon: string;
  path?: string;
  exact?: boolean;
  children?: SubMenuItem[];
}

interface BottomNavItem {
  path: string;
  label: string;
  icon: string;
  exact: boolean;
}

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
  private readonly router = inject(Router);
  private healthTimer: ReturnType<typeof setInterval> | null = null;

  readonly health = signal<HealthResponse | null>(null);
  readonly healthError = signal(false);
  readonly apiOriginInput = signal(this.api.activeApiOrigin);
  readonly showBackendBar = signal(false);

  readonly mobileDrawerOpen = signal(false);
  readonly desktopSidebarCollapsed = signal(false);

  /** All menu groups start collapsed by default for clean, distraction-free navigation. */
  readonly expandedMenus = signal<Record<string, boolean>>({});

  /** Role-aware menu groups derived dynamically from Admin vs Guest login state. */
  readonly menuGroups = computed<NavMenuGroup[]>(() => {
    const isAdmin = this.auth.isAuthenticated();

    const sharedScanner: NavMenuGroup = {
      id: 'scanner',
      label: 'Live Scanner',
      icon: 'CAM',
      path: '/',
      exact: true,
      children: [
        { label: 'Live Camera Stream', path: '/' },
        { label: 'Quick Photo Capture', path: '/upload', queryParams: { mode: 'image' } },
      ],
    };

    const sharedUpload: NavMenuGroup = {
      id: 'upload',
      label: isAdmin ? 'Upload & Domain Media' : 'Upload & Scan',
      icon: 'UP',
      path: '/upload',
      children: [
        { label: 'Photo Plate Scan', path: '/upload', queryParams: { mode: 'image' } },
        { label: 'Handwritten / Temp Plate', path: '/upload', queryParams: { mode: 'handwritten' } },
        { label: 'Video Stream Analysis', path: '/upload', queryParams: { mode: 'video' } },
        ...(isAdmin
          ? [{ label: 'Society Parking Training', path: '/admin', queryParams: { tab: 'studio' } }]
          : []),
      ],
    };

    const sharedPlates: NavMenuGroup = {
      id: 'plates',
      label: 'Detections Feed',
      icon: 'LOG',
      path: '/plates',
      children: [
        { label: 'All Detected Plates', path: '/plates' },
        { label: 'Flagged Guardrail Plates', path: '/plates', queryParams: { guardrail: 'FLAGGED' } },
        { label: 'Camera Detections', path: '/plates', queryParams: { type: 'camera' } },
        { label: 'Photo Detections', path: '/plates', queryParams: { type: 'image' } },
        { label: 'Handwritten Plates', path: '/plates', queryParams: { type: 'handwritten' } },
        { label: 'Video Detections', path: '/plates', queryParams: { type: 'video' } },
      ],
    };

    const localFlowItem: SubMenuItem[] = !this.api.isPublicHost
      ? [{ label: 'Usage Flow Diagrams (Local)', path: '/flows' }]
      : [];

    if (isAdmin) {
      return [
        sharedScanner,
        sharedUpload,
        sharedPlates,
        {
          id: 'admin',
          label: 'Admin & AI Studio',
          icon: 'CFG',
          path: '/admin',
          children: [
            { label: 'Model Studio (Base / Domain)', path: '/admin', queryParams: { tab: 'studio' } },
            { label: 'Export ONNX / GGUF & Deploy', path: '/admin', queryParams: { tab: 'deploy' } },
            { label: 'Hyperparameters', path: '/admin', queryParams: { tab: 'hyper' } },
            { label: 'Guardrails & Rules', path: '/admin', queryParams: { tab: 'guardrails' } },
            { label: 'Audit Logs', path: '/admin', queryParams: { tab: 'audit' } },
            { label: 'API Docs & Endpoints (35)', path: '/admin', queryParams: { tab: 'apis' } },
          ],
        },
        {
          id: 'docs',
          label: 'API Docs & Guides',
          icon: 'DOC',
          children: [
            { label: 'Swagger UI (/docs)', externalHref: this.api.swaggerUrl },
            { label: 'OpenAPI JSON', externalHref: this.api.openApiUrl },
            { label: 'All API Endpoints (35)', path: '/admin', queryParams: { tab: 'apis' } },
            ...localFlowItem,
            { label: 'How to Use (English)', action: 'guide-en' },
            { label: 'उपयोग गाइड (हिंदी)', action: 'guide-hi' },
          ],
        },
      ];
    }

    return [
      sharedScanner,
      sharedUpload,
      {
        id: 'docs',
        label: 'Help & Guides',
        icon: 'DOC',
        children: [
          ...localFlowItem,
          { label: 'How to Use (English)', action: 'guide-en' },
          { label: 'उपयोग गाइड (हिंदी)', action: 'guide-hi' },
        ],
      },
      {
        id: 'login',
        label: 'Admin & Sample Login',
        icon: 'KEY',
        path: '/login',
        children: [
          { label: 'Mobile + OTP Sign In', path: '/login' },
          { label: 'Sample Login Guide', action: 'guide-en' },
        ],
      },
    ];
  });

  readonly bottomNavItems = computed<BottomNavItem[]>(() => {
    if (this.auth.isAuthenticated()) {
      return [
        { path: '/', label: 'Scan', icon: 'CAM', exact: true },
        { path: '/upload', label: 'Upload', icon: 'UP', exact: false },
        { path: '/plates', label: 'Feed', icon: 'LOG', exact: false },
        { path: '/admin', label: 'Admin', icon: 'CFG', exact: false },
      ];
    }
    return [
      { path: '/', label: 'Scan', icon: 'CAM', exact: true },
      { path: '/upload', label: 'Upload', icon: 'UP', exact: false },
      { path: '/guide', label: 'Guide', icon: 'DOC', exact: false },
      { path: '/login', label: 'Login', icon: 'KEY', exact: false },
    ];
  });

  readonly hasAnyExpandedMenu = computed(() =>
    Object.values(this.expandedMenus()).some(Boolean)
  );

  constructor() {
    effect(() => {
      // Track auth changes and keep all menus collapsed on role switch.
      this.auth.isAuthenticated();
      this.expandedMenus.set({});
    });
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.guideModal.isOpen()) {
      this.guideModal.close();
    }
    if (this.mobileDrawerOpen()) {
      this.mobileDrawerOpen.set(false);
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

  toggleMenuGroup(id: string): void {
    const isCurrentlyOpen = Boolean(this.expandedMenus()[id]);
    this.expandedMenus.set(isCurrentlyOpen ? {} : { [id]: true });
  }

  selectMenuGroup(group: NavMenuGroup): void {
    if (group.children?.length) {
      this.expandedMenus.set({ [group.id]: true });
    } else {
      this.expandedMenus.set({});
    }
    this.closeDrawer();
  }

  toggleAllMenus(): void {
    if (this.hasAnyExpandedMenu()) {
      this.expandedMenus.set({});
      return;
    }
    const allOpen: Record<string, boolean> = {};
    for (const group of this.menuGroups()) {
      if (group.children?.length) {
        allOpen[group.id] = true;
      }
    }
    this.expandedMenus.set(allOpen);
  }

  isMenuExpanded(id: string): boolean {
    return Boolean(this.expandedMenus()[id]);
  }

  toggleSidebarMode(): void {
    if (typeof window !== 'undefined' && window.innerWidth < 992) {
      this.mobileDrawerOpen.set(!this.mobileDrawerOpen());
    } else {
      this.desktopSidebarCollapsed.set(!this.desktopSidebarCollapsed());
    }
  }

  closeDrawer(): void {
    this.mobileDrawerOpen.set(false);
  }

  onSubMenuClick(sub: SubMenuItem): void {
    if (sub.action === 'guide-en') {
      this.guideModal.open('en');
      this.closeDrawer();
      return;
    }
    if (sub.action === 'guide-hi') {
      this.guideModal.open('hi');
      this.closeDrawer();
      return;
    }
    if (sub.path) {
      this.router.navigate([sub.path], { queryParams: sub.queryParams || {} });
      this.closeDrawer();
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
