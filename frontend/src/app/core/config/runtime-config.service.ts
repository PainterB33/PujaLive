import { Injectable, signal } from '@angular/core';

export interface RuntimeConfig {
  apiBaseUrl: string;
}

@Injectable({ providedIn: 'root' })
export class RuntimeConfigService {
  private readonly apiBaseUrlSignal = signal<string>('/api');

  readonly apiBaseUrl = this.apiBaseUrlSignal.asReadonly();

  async load(): Promise<void> {
    try {
      const response = await fetch('/config.json', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (!response.ok) {
        return;
      }
      const data = (await response.json()) as Partial<RuntimeConfig>;
      if (typeof data.apiBaseUrl === 'string' && data.apiBaseUrl.trim().length > 0) {
        this.apiBaseUrlSignal.set(data.apiBaseUrl.trim().replace(/\/+$/, ''));
      }
    } catch {
      // Fallback to same-origin /api if /config.json is temporarily unavailable
    }
  }

  isCrossOrigin(): boolean {
    const base = this.apiBaseUrlSignal();
    if (!base.startsWith('http://') && !base.startsWith('https://')) {
      return false;
    }
    if (typeof window === 'undefined') {
      return false;
    }
    try {
      return new URL(base).origin !== window.location.origin;
    } catch {
      return false;
    }
  }

  buildUrl(path: string): string {
    const base = this.apiBaseUrlSignal().replace(/\/+$/, '');
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return `${base}${normalizedPath}`;
  }

  /**
   * Resolves backend-served asset paths (`/uploads/...`) against the API origin
   * when the API is cross-origin; absolute URLs pass through untouched.
   */
  resolveAssetUrl(path: string): string {
    if (/^https?:\/\//i.test(path)) return path;
    const base = this.apiBaseUrlSignal();
    if (base.startsWith('http://') || base.startsWith('https://')) {
      try {
        return new URL(path, new URL(base).origin).toString();
      } catch {
        return path;
      }
    }
    return path;
  }
}
