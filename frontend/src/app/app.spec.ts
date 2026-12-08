import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { TranslocoTestingModule } from '@jsverse/transloco';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../public/i18n/en.json';
import es from '../../public/i18n/es.json';
import { App } from './app';
import { RuntimeConfigService } from './core/config/runtime-config.service';
import { credentialsInterceptor } from './core/http/credentials.interceptor';

describe('App', () => {
  let httpTesting: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [
        App,
        TranslocoTestingModule.forRoot({
          langs: { es, en },
          translocoConfig: {
            availableLangs: ['es', 'en'],
            defaultLang: 'es',
            reRenderOnLangChange: true,
          },
        }),
      ],
      providers: [
        provideHttpClient(withInterceptors([credentialsInterceptor])),
        provideHttpClientTesting(),
      ],
    }).compileComponents();

    httpTesting = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpTesting.verify();
    vi.restoreAllMocks();
  });

  it('loads /config.json and updates apiBaseUrl', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ apiBaseUrl: 'https://api.example.com/api/' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const runtimeConfig = TestBed.inject(RuntimeConfigService);
    await runtimeConfig.load();

    expect(fetchSpy).toHaveBeenCalledWith('/config.json', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    expect(runtimeConfig.apiBaseUrl()).toBe('https://api.example.com/api');
    expect(runtimeConfig.buildUrl('/health')).toBe('https://api.example.com/api/health');
    expect(runtimeConfig.isCrossOrigin()).toBe(true);
  });

  it('fetches /api/health, renders status, and switches language', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();

    const req = httpTesting.expectOne('/api/health');
    expect(req.request.method).toBe('GET');
    req.flush({ status: 'ok', db: 'up', time: '2026-12-08T20:00:00.000Z' });

    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('h1')?.textContent).toContain('PujaLive');
    expect(el.textContent).toContain('Operativo');
    expect(el.textContent).toContain('Conectada');

    const select = el.querySelector<HTMLSelectElement>('#lang-select');
    expect(select).toBeTruthy();
    select!.value = 'en';
    select!.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.textContent).toContain('Operational');
    expect(el.textContent).toContain('Connected');
  });
});
