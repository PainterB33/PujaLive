import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import { finalize } from 'rxjs/operators';
import { AuthService } from '../../../core/auth/auth.service';
import { toApiError, type ApiErrorInfo } from '../../../core/http/api-error';
import { LanguageService, type AppLanguage } from '../../../core/i18n/language.service';
import { formatCop } from '../../../core/format/format';

interface FieldError {
  field: string;
  params?: Record<string, unknown>;
}

@Component({
  selector: 'app-register',
  imports: [FormsModule, RouterLink, TranslocoPipe],
  templateUrl: './register.component.html',
  styleUrl: '../login/auth-pages.scss',
})
export class RegisterComponent {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly transloco = inject(TranslocoService);
  private readonly languageService = inject(LanguageService);

  protected readonly loading = signal(false);
  protected readonly error = signal<ApiErrorInfo | null>(null);
  protected readonly fieldErrors = signal<FieldError[]>([]);

  protected name = '';
  protected email = '';
  protected password = '';

  protected onSubmit(): void {
    this.error.set(null);
    this.fieldErrors.set([]);
    this.loading.set(true);
    this.auth
      .register({ name: this.name, email: this.email, password: this.password })
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: () => void this.router.navigate(['/']),
        error: (err) => this.handleError(err),
      });
  }

  protected fieldError(field: string): FieldError | undefined {
    return this.fieldErrors().find((e) => e.field === field);
  }

  protected fieldMessage(field: string): string {
    const error = this.fieldError(field);
    if (!error) return '';
    const params = this.normalizeParams(error.field, error.params);
    const key = `errors.fields.${error.field}`;
    return params ? this.transloco.translate(key, params) : this.transloco.translate(key);
  }

  protected clearFieldError(field: string): void {
    this.fieldErrors.update((errors) => errors.filter((e) => e.field !== field));
  }

  private normalizeParams(
    field: string,
    params?: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    if (!params) return undefined;
    if (field === 'starting_price' || field === 'min_increment') {
      const lang = this.currentLang();
      return {
        min: formatCop(Number(params['min']), lang),
        max: formatCop(Number(params['max']), lang),
      };
    }
    return params;
  }

  private handleError(err: unknown): void {
    const apiError = toApiError(err);
    if (apiError.field && ['name', 'email', 'password'].includes(apiError.field)) {
      this.fieldErrors.set([{ field: apiError.field, params: apiError.params }]);
    } else {
      this.error.set(apiError);
    }
  }

  private currentLang(): AppLanguage {
    return this.languageService.currentLang();
  }
}
