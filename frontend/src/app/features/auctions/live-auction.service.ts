import { inject, Injectable, signal } from '@angular/core';
import { RuntimeConfigService } from '../../core/config/runtime-config.service';
import type {
  AuctionBidEvent,
  AuctionDetail,
  AuctionStatusEvent,
  AuctionStreamSnapshot,
  AuctionViewersEvent,
  RecentBid,
} from './auction.model';

export interface LiveAuctionState {
  auction: AuctionStreamSnapshot['auction'];
  recentBids: RecentBid[];
  viewers: number;
}

export type LiveConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed';

const HISTORY_LIMIT = 20;
const EVENT_SOURCE_CLOSED = 2;

/**
 * Wraps EventSource for the public auction stream (§5.3). Every (re)connect
 * starts with a `snapshot`, so the client simply replaces its state instead of
 * replaying missed events. The browser handles automatic reconnection; this
 * service exposes connection state for the UI indicator.
 */
@Injectable({ providedIn: 'root' })
export class LiveAuctionService {
  private readonly runtimeConfig = inject(RuntimeConfigService);

  private source: EventSource | null = null;
  private auctionId: string | null = null;

  readonly state = signal<LiveAuctionState | null>(null);
  readonly connection = signal<LiveConnectionState>('idle');
  /** serverNow of the latest snapshot only; used to correct the client clock. */
  readonly serverNowIso = signal<string | null>(null);
  /** Skew between the client clock and the latest snapshot's serverNow. */
  readonly serverOffsetMs = signal(0);
  /** Local timestamp of the last bid that extended closesAt (RN-06 chip). */
  readonly lastExtendedAt = signal(0);

  connect(auctionId: string): void {
    if (
      this.auctionId === auctionId &&
      this.source &&
      this.source.readyState !== EVENT_SOURCE_CLOSED
    ) {
      return;
    }

    this.disconnect();
    this.auctionId = auctionId;
    this.connection.set('connecting');

    const source = new EventSource(this.runtimeConfig.buildUrl(`/auctions/${auctionId}/stream`), {
      withCredentials: this.runtimeConfig.isCrossOrigin(),
    });
    this.source = source;

    source.onopen = () => {
      if (this.source === source) this.connection.set('connected');
    };
    source.onerror = () => {
      if (this.source !== source) return;
      this.connection.set(source.readyState === EVENT_SOURCE_CLOSED ? 'closed' : 'reconnecting');
    };

    source.addEventListener('snapshot', (event) => this.handleSnapshot(event));
    source.addEventListener('bid', (event) => this.handleBid(event));
    source.addEventListener('status', (event) => this.handleStatus(event));
    source.addEventListener('viewers', (event) => this.handleViewers(event));
  }

  /**
   * Merges a fresh REST detail into the live state — used when the payment
   * state changes outside the SSE stream (hosted checkout return, §5.4).
   */
  updateAuction(auction: AuctionDetail): void {
    this.state.update((current) =>
      current ? { ...current, auction } : { auction, recentBids: [], viewers: 0 },
    );
    this.serverNowIso.set(auction.serverNow);
    this.serverOffsetMs.set(Date.parse(auction.serverNow) - Date.now());
  }

  disconnect(): void {
    this.source?.close();
    this.source = null;
    this.auctionId = null;
    this.state.set(null);
    this.serverNowIso.set(null);
    this.serverOffsetMs.set(0);
    this.lastExtendedAt.set(0);
    this.connection.set('idle');
  }

  private handleSnapshot(event: Event): void {
    const snapshot = this.parse<AuctionStreamSnapshot>(event);
    if (!snapshot?.auction) return;
    this.state.set({
      auction: snapshot.auction,
      recentBids: snapshot.recentBids ?? [],
      viewers: snapshot.viewers ?? 0,
    });
    this.serverNowIso.set(snapshot.auction.serverNow);
    this.serverOffsetMs.set(Date.parse(snapshot.auction.serverNow) - Date.now());
    this.connection.set('connected');
  }

  private handleBid(event: Event): void {
    const data = this.parse<AuctionBidEvent>(event);
    const current = this.state();
    if (!data || !current) return;

    if (Date.parse(data.closesAt) > Date.parse(current.auction.closesAt)) {
      this.lastExtendedAt.set(Date.now());
    }

    const bid: RecentBid = {
      id: data.bidId,
      bidderAlias: data.bidderAlias,
      amount: data.amount,
      seq: data.seq,
      acceptedAt: data.acceptedAt,
    };
    this.state.set({
      auction: {
        ...current.auction,
        status: 'live',
        currentPrice: data.currentPrice,
        bidCount: Math.max(current.auction.bidCount, data.seq),
        closesAt: data.closesAt,
        leaderAlias: data.bidderAlias,
      },
      recentBids: [bid, ...current.recentBids.filter((item) => item.id !== bid.id)].slice(
        0,
        HISTORY_LIMIT,
      ),
      viewers: current.viewers,
    });
  }

  private handleStatus(event: Event): void {
    const data = this.parse<AuctionStatusEvent>(event);
    if (!data?.status) return;
    this.state.update((current) => {
      if (!current) return current;
      return {
        ...current,
        auction: {
          ...current.auction,
          status: data.status,
          winnerAlias:
            'winnerAlias' in data ? (data.winnerAlias ?? null) : current.auction.winnerAlias,
        },
      };
    });
  }

  private handleViewers(event: Event): void {
    const data = this.parse<AuctionViewersEvent>(event);
    if (typeof data?.viewers !== 'number') return;
    this.state.update((current) => (current ? { ...current, viewers: data.viewers } : current));
  }

  private parse<T>(event: Event): T | null {
    const data = (event as MessageEvent).data;
    if (typeof data !== 'string') return null;
    try {
      return JSON.parse(data) as T;
    } catch {
      return null;
    }
  }
}
