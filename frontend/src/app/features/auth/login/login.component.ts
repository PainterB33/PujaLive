import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import { finalize } from 'rxjs/operators';
import { AuthService } from '../../../core/auth/auth.service';
import { toApiError, type ApiErrorInfo } from '../../../core/http/api-error';

@Component({
  selector: 'app-login',
  imports: [FormsModule, RouterLink, TranslocoPipe],
  templateUrl: './login.component.html',
  styleUrl: './auth-pages.scss',
})
export class LoginComponent {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly transloco = inject(TranslocoService);

  protected readonly loading = signal(false);
  protected readonly demoLoading = signal(false);
  protected readonly error = signal<ApiErrorInfo | null>(null);

  protected email = '';
  protected password = '';

  protected onSubmit(): void {
    this.error.set(null);
    this.loading.set(true);
    this.auth
      .login({ email: this.email, password: this.password })
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: () => this.goNext(),
        error: (err) => this.handleError(err),
      });
  }

  protected onDemo(): void {
    this.error.set(null);
    this.demoLoading.set(true);
    this.auth
      .demo()
      .pipe(finalize(() => this.demoLoading.set(false)))
      .subscribe({
        next: () => this.goNext(),
        error: (err) => this.handleError(err),
      });
  }

  private handleError(err: unknown): void {
    this.error.set(toApiError(err));
  }

  private goNext(): void {
    const next = this.route.snapshot.queryParamMap.get('next');
    void this.router.navigateByUrl(next && next.startsWith('/') ? next : '/');
  }

  protected errorText(code: string): string {
    return this.transloco.translate(`errors.${code}`);
  }
}
