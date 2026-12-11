import { Component, inject, type OnInit } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { TranslocoPipe } from '@jsverse/transloco';
import { AuthService } from './core/auth/auth.service';
import { RegistrationNoticesService } from './core/auth/registration-notices.service';
import { type AppLanguage, LanguageService } from './core/i18n/language.service';

@Component({
  selector: 'app-root',
  imports: [RouterLink, RouterLinkActive, RouterOutlet, TranslocoPipe],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App implements OnInit {
  protected readonly auth = inject(AuthService);
  protected readonly notices = inject(RegistrationNoticesService);
  protected readonly languageService = inject(LanguageService);

  ngOnInit(): void {
    this.auth.restore().subscribe();
  }

  protected onLanguageChange(event: Event): void {
    const select = event.target as HTMLSelectElement;
    this.setLanguage(select.value === 'en' ? 'en' : 'es');
  }

  protected setLanguage(lang: AppLanguage): void {
    this.languageService.setLanguage(lang);
  }

  protected onLogout(): void {
    this.auth.logout().subscribe();
  }
}
