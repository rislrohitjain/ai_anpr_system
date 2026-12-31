import { CommonModule } from '@angular/common';
import { Component, Input, inject } from '@angular/core';
import { Router } from '@angular/router';
import { AuthService } from '../../core/services/auth.service';
import { GuideLang, GuideModalService } from '../../core/services/guide-modal.service';

@Component({
  selector: 'app-portal-guide',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './portal-guide.component.html',
  styleUrl: './portal-guide.component.scss',
})
export class PortalGuideComponent {
  readonly auth = inject(AuthService);
  readonly guideModal = inject(GuideModalService);
  private readonly router = inject(Router);

  @Input() isModal = false;

  readonly permissionsMatrixEn = [
    { feature: 'Live Camera Scanner (WS :7004 / HTTP :7002)', guest: 'Allowed', admin: 'Allowed' },
    { feature: 'Photo, Handwritten & Video Upload', guest: 'Allowed', admin: 'Allowed' },
    { feature: 'View Detections Feed & Dashboard KPIs', guest: 'Read-Only', admin: 'Full Access' },
    { feature: 'Delete Plate Records (Audit-Logged)', guest: 'Locked', admin: 'Allowed' },
    { feature: 'Model Path, Local LLM & Hot-Reload', guest: 'Locked', admin: 'Allowed' },
    { feature: 'Inference Hyperparameters & Guardrails', guest: 'Locked', admin: 'Allowed' },
    { feature: 'Register New Admin Mobiles & View Audit Logs', guest: 'Locked', admin: 'Allowed' },
  ];

  readonly permissionsMatrixHi = [
    { feature: 'लाइव कैमरा स्कैनर (WS :7004 / HTTP :7002)', guest: 'अनुमति है', admin: 'अनुमति है' },
    { feature: 'फ़ोटो, हस्तलिखित प्लेट और वीडियो अपलोड', guest: 'अनुमति है', admin: 'अनुमति है' },
    { feature: 'डिटेक्शन फ़ीड और डैशबोर्ड आंकड़े देखना', guest: 'केवल देखना', admin: 'पूर्ण नियंत्रण' },
    { feature: 'नंबर प्लेट रिकॉर्ड हटाना (ऑडिट लॉग सहित)', guest: 'लॉक है', admin: 'अनुमति है' },
    { feature: 'ONNX मॉडल पथ, लोकल LLM और हॉट-रीलोड', guest: 'लॉक है', admin: 'अनुमति है' },
    { feature: 'हाइपरपैरामीटर और गार्डरेल्स बदलना', guest: 'लॉक है', admin: 'अनुमति है' },
    { feature: 'नया एडमिन मोबाइल जोड़ना और ऑडिट लॉग देखना', guest: 'लॉक है', admin: 'अनुमति है' },
  ];

  setLang(lang: GuideLang): void {
    this.guideModal.setLang(lang);
  }

  navigateAndClose(path: string): void {
    if (this.isModal) {
      this.guideModal.close();
    }
    this.router.navigate([path]);
  }
}
