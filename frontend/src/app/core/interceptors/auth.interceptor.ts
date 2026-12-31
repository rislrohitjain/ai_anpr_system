import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { catchError, throwError } from 'rxjs';
import { AuthService } from '../services/auth.service';

export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const auth = inject(AuthService);
  const router = inject(Router);
  const token = auth.token();

  const authReq = token
    ? req.clone({
        setHeaders: {
          Authorization: `Bearer ${token}`,
        },
      })
    : req;

  return next(authReq).pipe(
    catchError((err: unknown) => {
      if (err instanceof HttpErrorResponse && err.status === 401) {
        const isProtectedCall =
          req.url.includes('/api/admin') ||
          (req.method === 'DELETE' && req.url.includes('/api/plates/'));
        if (isProtectedCall) {
          auth.clearLocalSession();
          router.navigate(['/login'], {
            queryParams: { returnUrl: router.url || '/admin' },
          });
        }
      }
      return throwError(() => err);
    })
  );
};
