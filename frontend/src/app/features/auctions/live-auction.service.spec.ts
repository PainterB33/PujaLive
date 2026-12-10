import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuctionDetail, AuctionStreamSnapshot } from './auction.model';
import { LiveAuctionService } from './live-auction.service';

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  readonly url: string;
  readonly withCredentials: boolean;
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;

  private readonly listeners = new Map<string, EventListenerOrEventListenerObject[]>();

  constructor(url: string, init?: EventSourceInit) {
    this.url = url;
    this.withCredentials = init?.withCredentials === true;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const listeners = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      listeners.filter((item) => item !== listener),
    );
  }

  close(): void {
    this.readyState = 2;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  networkError(): void {
    this.readyState = 0;
    this.onerror?.();
  }

  fail(): void {
    this.readyState = 2;
    this.onerror?.();
  }

  dispatch(type: string, data: unknown): void {
    const event = new MessageEvent(type, { data: JSON.stringify(data) });
    for (const listener of this.listeners.get(type) ?? []) {
      if (typeof listener === 'function') {
        listener(event);
      } else {
        listener.handleEvent(event);
      }
    }
  }
}

function auctionDetail(overrides: Partial<AuctionDetail> = {}): AuctionDetail {
  return {
    id: 'auction-1',
    title: 'Lot',
    description: 'Desc',
    category: 'art',
    photoUrl: '/uploads/photo.webp',
    startingPrice: 100_000,
    minIncrement: 10_000,
    startsAt: '2026-01-01T00:00:00.000Z',
    closesAt: '2026-01-01T00:10:00.000Z',
    durationSeconds: 600,
    status: 'live',
    currentPrice: 100_000,
    bidCount: 1,
    sellerAlias: 'seller',
    isDemo: false,
    createdAt: '2025-12-31T00:00:00.000Z',
    serverNow: '2026-01-01T00:01:00.000Z',
    winnerAlias: null,
    leaderAlias: 'bidder-1',
    payment: null,
    ...overrides,
  };
}

function snapshot(overrides: Partial<AuctionStreamSnapshot> = {}): AuctionStreamSnapshot {
  return {
    auction: auctionDetail(),
    recentBids: [
      {
        id: 'bid-1',
        bidderAlias: 'bidder-1',
        amount: 100_000,
        seq: 1,
        acceptedAt: '2026-01-01T00:00:30.000Z',
      },
    ],
    viewers: 3,
    ...overrides,
  };
}

describe('LiveAuctionService', () => {
  let service: LiveAuctionService;

  beforeEach(() => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    TestBed.configureTestingModule({});
    service = TestBed.inject(LiveAuctionService);
  });

  afterEach(() => {
    service.disconnect();
    vi.unstubAllGlobals();
  });

  it('connects to the stream and replaces state with the snapshot', () => {
    service.connect('auction-1');

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0]?.url).toBe('/api/auctions/auction-1/stream');
    expect(service.connection()).toBe('connecting');

    const source = FakeEventSource.instances[0];
    source?.open();
    source?.dispatch('snapshot', snapshot());

    expect(service.connection()).toBe('connected');
    expect(service.state()?.auction.title).toBe('Lot');
    expect(service.state()?.recentBids).toHaveLength(1);
    expect(service.state()?.viewers).toBe(3);
    expect(service.serverNowIso()).toBe('2026-01-01T00:01:00.000Z');
  });

  it('applies bid, status and viewers events to the current state', () => {
    service.connect('auction-1');
    const source = FakeEventSource.instances[0];
    source?.dispatch('snapshot', snapshot());

    source?.dispatch('bid', {
      bidId: 'bid-2',
      bidderAlias: 'bidder-2',
      amount: 120_000,
      seq: 2,
      currentPrice: 120_000,
      closesAt: '2026-01-01T00:10:30.000Z',
      acceptedAt: '2026-01-01T00:02:00.000Z',
    });

    expect(service.state()?.auction.currentPrice).toBe(120_000);
    expect(service.state()?.auction.bidCount).toBe(2);
    expect(service.state()?.auction.leaderAlias).toBe('bidder-2');
    expect(service.state()?.recentBids[0]?.id).toBe('bid-2');
    expect(service.lastExtendedAt()).toBeGreaterThan(0);

    source?.dispatch('status', { status: 'ended', winnerAlias: 'bidder-2' });
    source?.dispatch('viewers', { viewers: 1 });

    expect(service.state()?.auction.status).toBe('ended');
    expect(service.state()?.auction.winnerAlias).toBe('bidder-2');
    expect(service.state()?.viewers).toBe(1);
  });

  it('marks reconnecting on network errors and accepts a fresh snapshot', () => {
    service.connect('auction-1');
    const source = FakeEventSource.instances[0];
    source?.dispatch('snapshot', snapshot());

    source?.networkError();
    expect(service.connection()).toBe('reconnecting');

    source?.open();
    source?.dispatch(
      'snapshot',
      snapshot({
        auction: auctionDetail({ currentPrice: 150_000, bidCount: 3, leaderAlias: 'bidder-3' }),
        viewers: 5,
      }),
    );

    expect(service.connection()).toBe('connected');
    expect(service.state()?.auction.currentPrice).toBe(150_000);
    expect(service.state()?.auction.leaderAlias).toBe('bidder-3');
    expect(service.state()?.viewers).toBe(5);
  });
});
