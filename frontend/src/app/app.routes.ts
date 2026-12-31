import { Routes } from '@angular/router';
import { adminAuthGuard } from './core/guards/admin-auth.guard';
import { AdminControlComponent } from './features/admin-control/admin-control.component';
import { AdminLoginComponent } from './features/admin-login/admin-login.component';
import { DetectionsFeedComponent } from './features/detections-feed/detections-feed.component';
import { FlowDiagramsComponent } from './features/flow-diagrams/flow-diagrams.component';
import { LiveScannerComponent } from './features/live-scanner/live-scanner.component';
import { MediaUploadComponent } from './features/media-upload/media-upload.component';
import { PortalGuideComponent } from './features/portal-guide/portal-guide.component';

export const routes: Routes = [
  { path: '', component: LiveScannerComponent, title: 'Live Scanner | ai_anpr_system' },
  { path: 'scanner', redirectTo: '', pathMatch: 'full' },
  { path: 'upload', component: MediaUploadComponent, title: 'Media Upload | ai_anpr_system' },
  { path: 'plates', component: DetectionsFeedComponent, title: 'Detections Feed | ai_anpr_system' },
  { path: 'guide', component: PortalGuideComponent, title: 'How to Use | ai_anpr_system' },
  { path: 'flows', component: FlowDiagramsComponent, title: 'Usage Flow Diagrams | ai_anpr_system' },
  { path: 'login', component: AdminLoginComponent, title: 'Admin Login | ai_anpr_system' },
  {
    path: 'admin',
    component: AdminControlComponent,
    canActivate: [adminAuthGuard],
    title: 'Admin Control | ai_anpr_system',
  },
  { path: '**', redirectTo: '' },
];
