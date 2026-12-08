import { DatePipe } from '@angular/common';
import { Component, inject, type OnInit, signal } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import { RuntimeConfigService } from './core/config/runtime-config.service';
import { ApiClient, type HealthResponse } from './core/http/api-client.service';
import { type AppLanguage, LanguageService } from './core/i18n/language.service';
import { HealthStreamService } from './core/sse/health-stream.service';

@Component({
  selector: 'app-root',
  imports: [DatePipe, TranslocoPipe],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App implements OnInit {
  private readonly apiClient = inject(ApiClient);
  protected readonly runtimeConfig = inject(RuntimeConfigService);
  protected readonly healthStream = inject(HealthStreamService);
  protected readonly languageService = inject(LanguageService);

  protected readonly health = signal<HealthResponse | null>(null);
  protected readonly loadingHealth = signal<boolean>(false);
  protected readonly healthErrorCode = signal<string | null>(null);

  ngOnInit(): void {
    this.refreshHealth();
    this.healthStream.connect();
  }

  protected refreshHealth(): void {
    this.loadingHealth.set(true);
    this.healthErrorCode.set(null);

    this.apiClient.getHealth().subscribe({
      next: (data) => {
        this.health.set(data);
        this.loadingHealth.set(false);
      },
      error: () => {
        this.healthErrorCode.set('HEALTH_FETCH_FAILED');
        this.loadingHealth.set(false);
      },
    });
  }

  protected onLanguageChange(event: Event): void {
    const select = event.target as HTMLSelectElement;
    const value = select.value === 'en' ? 'en' : 'es';
    this.setLanguage(value);
  }

  protected setLanguage(lang: AppLanguage): void {
    this.languageService.setLanguage(lang);
  }
}
