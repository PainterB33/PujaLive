import { HttpClient } from '@angular/common/http';
import { computed, inject, Injectable, signal } from '@angular/core';
import { Observable, of } from 'rxjs';
import { catchError, map, tap } from 'rxjs/operators';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { toApiError, type ApiErrorInfo } from '../http/api-error';
import type { PublicUser } from './user.model';

interface AuthResponse {
  user: PublicUser;
}

/**
 * Session state for the UI. The session itself lives in an HttpOnly cookie;
 * this service only mirrors the public user and exposes auth actions.
 */
@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly http = inject(HttpClient);
  private readonly runtimeConfig = inject(RuntimeConfigService);

  private readonly userSignal = signal<PublicUser | null>(null);
  private restoreRequest: Observable<PublicUser | null> | null = null;

  readonly user = this.userSignal.asReadonly();
  readonly isAuthenticated = computed(() => this.userSignal() !== null);

  /** GET /api/auth/me — resolves null when there is no valid session. */
  restore(): Observable<PublicUser | null> {
    if (this.restoreRequest) return this.restoreRequest;
    this.restoreRequest = this.http.get<AuthResponse>(this.runtimeConfig.buildUrl('/auth/me')).pipe(
      map((res) => res.user),
      tap((user) => this.userSignal.set(user)),
      catchError(() => {
        this.userSignal.set(null);
        return of(null);
      }),
      tap(() => {
        this.restoreRequest = null;
      }),
    );
    return this.restoreRequest;
  }

  register(input: { name: string; email: string; password: string }): Observable<PublicUser> {
    return this.http.post<AuthResponse>(this.runtimeConfig.buildUrl('/auth/register'), input).pipe(
      map((res) => res.user),
      tap((user) => this.userSignal.set(user)),
    );
  }

  login(input: { email: string; password: string }): Observable<PublicUser> {
    return this.http.post<AuthResponse>(this.runtimeConfig.buildUrl('/auth/login'), input).pipe(
      map((res) => res.user),
      tap((user) => this.userSignal.set(user)),
    );
  }

  demo(): Observable<PublicUser> {
    return this.http.post<AuthResponse>(this.runtimeConfig.buildUrl('/auth/demo'), {}).pipe(
      map((res) => res.user),
      tap((user) => this.userSignal.set(user)),
    );
  }

  /** RF-013: exchange the emailed token for a verified account. */
  verifyEmail(token: string): Observable<{ verified: boolean }> {
    return this.http.post<{ verified: boolean }>(
      this.runtimeConfig.buildUrl('/auth/verify-email'),
      { token },
    );
  }

  logout(): Observable<void> {
    return this.http
      .post<void>(this.runtimeConfig.buildUrl('/auth/logout'), {})
      .pipe(tap(() => this.userSignal.set(null)));
  }

  /** Helper for components: subscribe and get a typed error envelope. */
  static errorOf(err: unknown): ApiErrorInfo {
    return toApiError(err);
  }
}
