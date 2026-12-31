import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Observable, catchError, map, of, tap } from 'rxjs';
import {
  AdminIdentity,
  AdminSessionResponse,
  OtpRequestResponse,
} from '../models/anpr.models';
import { AnprApiService } from './anpr-api.service';

const TOKEN_STORAGE_KEY = 'ai_anpr_admin_token';
const ADMIN_STORAGE_KEY = 'ai_anpr_admin_user';

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly http = inject(HttpClient);
  private readonly api = inject(AnprApiService);
  private readonly router = inject(Router);

  private readonly _token = signal<string | null>(this.readStoredToken());
  private readonly _admin = signal<AdminIdentity | null>(this.readStoredAdmin());
  private readonly _serverVerifiedAt = signal<number>(0);

  readonly token = this._token.asReadonly();
  readonly adminUser = this._admin.asReadonly();
  readonly isAuthenticated = computed(() => {
    const token = this._token();
    const admin = this._admin();
    if (!token || !admin || !admin.admin_id) return false;
    if (admin.expires_at) {
      const expMs = Date.parse(admin.expires_at);
      if (!Number.isNaN(expMs) && expMs <= Date.now()) {
        return false;
      }
    }
    return true;
  });

  requestOtp(mobileNumber: string): Observable<OtpRequestResponse> {
    return this.http.post<OtpRequestResponse>(`${this.api.apiBase}/auth/request-otp`, {
      mobile_number: mobileNumber,
    });
  }

  verifyOtp(mobileNumber: string, otpCode: string): Observable<AdminSessionResponse> {
    return this.http
      .post<AdminSessionResponse>(`${this.api.apiBase}/auth/verify-otp`, {
        mobile_number: mobileNumber,
        otp_code: otpCode,
      })
      .pipe(
        tap((res) => {
          this.persistSession(res.access_token, res.admin);
          this._serverVerifiedAt.set(Date.now());
        })
      );
  }

  /**
   * Verify with the backend (/api/auth/me) that the current bearer token maps
   * to an active Admin session before allowing access to /admin.
   */
  ensureVerifiedAdminSession(): Observable<boolean> {
    if (!this.isAuthenticated()) {
      this.clearLocalSession();
      return of(false);
    }

    const lastVerified = this._serverVerifiedAt();
    if (lastVerified > 0 && Date.now() - lastVerified < 15000) {
      return of(true);
    }

    return this.http.get<AdminIdentity>(`${this.api.apiBase}/auth/me`).pipe(
      tap((admin) => {
        if (!admin || !admin.admin_id) {
          this.clearLocalSession();
          return;
        }
        this._admin.set(admin);
        this._serverVerifiedAt.set(Date.now());
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(ADMIN_STORAGE_KEY, JSON.stringify(admin));
        }
      }),
      map((admin) => Boolean(admin && admin.admin_id)),
      catchError(() => {
        this.clearLocalSession();
        return of(false);
      })
    );
  }

  restoreSession(): void {
    const token = this._token();
    if (!token) return;

    this.http.get<AdminIdentity>(`${this.api.apiBase}/auth/me`).subscribe({
      next: (admin) => {
        this._admin.set(admin);
        this._serverVerifiedAt.set(Date.now());
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(ADMIN_STORAGE_KEY, JSON.stringify(admin));
        }
      },
      error: () => {
        this.clearLocalSession();
      },
    });
  }

  logout(redirectToLogin = false): void {
    const token = this._token();
    if (token) {
      this.http.post(`${this.api.apiBase}/auth/logout`, {}).subscribe({
        error: () => {
          // ignore network errors during logout
        },
      });
    }
    this.clearLocalSession();
    const onAdminRoute = this.router.url.startsWith('/admin');
    if (redirectToLogin || onAdminRoute) {
      this.router.navigate(['/login'], {
        queryParams: onAdminRoute ? { returnUrl: '/admin' } : undefined,
      });
    }
  }

  clearLocalSession(): void {
    this._token.set(null);
    this._admin.set(null);
    this._serverVerifiedAt.set(0);
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      localStorage.removeItem(ADMIN_STORAGE_KEY);
    }
  }

  private persistSession(token: string, admin: AdminIdentity): void {
    this._token.set(token);
    this._admin.set(admin);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
      localStorage.setItem(ADMIN_STORAGE_KEY, JSON.stringify(admin));
    }
  }

  private readStoredToken(): string | null {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  }

  private readStoredAdmin(): AdminIdentity | null {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(ADMIN_STORAGE_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as AdminIdentity;
    } catch {
      return null;
    }
  }
}
