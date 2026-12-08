import { DestroyRef, inject, Injectable, signal } from '@angular/core';
import { RuntimeConfigService } from '../config/runtime-config.service';

export type SseConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface HealthStreamTick {
  status: string;
  seq: number;
  time: string;
}

@Injectable({ providedIn: 'root' })
export class HealthStreamService {
  private readonly runtimeConfig = inject(RuntimeConfigService);
  private readonly destroyRef = inject(DestroyRef);

  private source: EventSource | null = null;

  private readonly stateSignal = signal<SseConnectionState>('disconnected');
  private readonly lastTickSignal = signal<HealthStreamTick | null>(null);
  private readonly eventCountSignal = signal<number>(0);

  readonly connectionState = this.stateSignal.asReadonly();
  readonly lastTick = this.lastTickSignal.asReadonly();
  readonly eventCount = this.eventCountSignal.asReadonly();

  constructor() {
    this.destroyRef.onDestroy(() => this.disconnect());
  }

  connect(): void {
    this.disconnect();
    if (typeof EventSource === 'undefined') {
      return;
    }

    this.stateSignal.set('connecting');
    const url = this.runtimeConfig.buildUrl('/health/stream');
    const source = new EventSource(url, {
      withCredentials: this.runtimeConfig.isCrossOrigin(),
    });
    this.source = source;

    source.onopen = () => {
      this.stateSignal.set('connected');
    };

    source.addEventListener('health', (event: MessageEvent<string>) => {
      this.stateSignal.set('connected');
      try {
        const parsed = JSON.parse(event.data) as HealthStreamTick;
        this.lastTickSignal.set(parsed);
        this.eventCountSignal.update((count) => count + 1);
      } catch {
        // Ignore malformed SSE payload
      }
    });

    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) {
        this.stateSignal.set('disconnected');
      } else {
        this.stateSignal.set('reconnecting');
      }
    };
  }

  disconnect(): void {
    if (this.source) {
      this.source.close();
      this.source = null;
    }
    this.stateSignal.set('disconnected');
  }
}
