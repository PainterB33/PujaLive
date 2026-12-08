import { DOCUMENT } from '@angular/common';
import { inject, Injectable, signal } from '@angular/core';
import { TranslocoService } from '@jsverse/transloco';

export type AppLanguage = 'es' | 'en';

const STORAGE_KEY = 'pujalive.lang';

@Injectable({ providedIn: 'root' })
export class LanguageService {
  private readonly transloco = inject(TranslocoService);
  private readonly document = inject(DOCUMENT);

  private readonly currentLangSignal = signal<AppLanguage>('es');
  readonly currentLang = this.currentLangSignal.asReadonly();

  init(): void {
    const initial = this.readSavedLanguage();
    this.applyLanguage(initial, false);
  }

  setLanguage(lang: AppLanguage): void {
    this.applyLanguage(lang, true);
  }

  private applyLanguage(lang: AppLanguage, persist: boolean): void {
    this.currentLangSignal.set(lang);
    this.transloco.setActiveLang(lang);
    this.document.documentElement.lang = lang;
    if (persist) {
      this.saveLanguage(lang);
    }
  }

  private readSavedLanguage(): AppLanguage {
    try {
      const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
      if (saved === 'es' || saved === 'en') {
        return saved;
      }
    } catch {
      // Ignore storage access errors (e.g. private browsing)
    }
    const browserLang = globalThis.navigator?.language?.toLowerCase() ?? '';
    return browserLang.startsWith('en') ? 'en' : 'es';
  }

  private saveLanguage(lang: AppLanguage): void {
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, lang);
    } catch {
      // Ignore storage access errors
    }
  }
}
