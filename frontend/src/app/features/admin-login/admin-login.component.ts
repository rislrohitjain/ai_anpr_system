import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { switchMap } from 'rxjs';
import {
  API_ENDPOINTS_CATALOG,
  ApiEndpointDoc,
} from '../../core/models/api-endpoints';
import { AnprApiService } from '../../core/services/anpr-api.service';
import { AuthService } from '../../core/services/auth.service';
import { GuideModalService } from '../../core/services/guide-modal.service';

@Component({
  selector: 'app-admin-login',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './admin-login.component.html',
  styleUrl: './admin-login.component.scss',
})
export class AdminLoginComponent implements OnInit, OnDestroy {
  readonly auth = inject(AuthService);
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

  readonly apiEndpoints: ApiEndpointDoc[] = API_ENDPOINTS_CATALOG;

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
