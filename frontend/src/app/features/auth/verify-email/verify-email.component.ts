import { Component, inject, OnInit, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { TranslocoPipe } from '@jsverse/transloco';
import { AuthService } from '../../../core/auth/auth.service';
import { toApiError, type ApiErrorInfo } from '../../../core/http/api-error';

type VerifyState = 'checking' | 'success' | 'error';

/**
 * RF-013: landing page for the verification link sent by email. Reads the
 * `token` query param once and calls POST /auth/verify-email — the backend
 * decides validity (single-use, 7-day expiry).
 */
@Component({
  selector: 'app-verify-email',
  imports: [RouterLink, TranslocoPipe],
  templateUrl: './verify-email.component.html',
  styleUrl: '../login/auth-pages.scss',
})
export class VerifyEmailComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly route = inject(ActivatedRoute);

  protected readonly state = signal<VerifyState>('checking');
  protected readonly error = signal<ApiErrorInfo | null>(null);

  ngOnInit(): void {
    const token = this.route.snapshot.queryParamMap.get('token');
    if (!token) {
      this.state.set('error');
      this.error.set({ code: 'EMAIL_TOKEN_INVALID', status: 400 });
      return;
    }
    this.auth.verifyEmail(token).subscribe({
      next: () => this.state.set('success'),
      error: (err) => {
        this.error.set(toApiError(err));
        this.state.set('error');
      },
    });
  }
}
