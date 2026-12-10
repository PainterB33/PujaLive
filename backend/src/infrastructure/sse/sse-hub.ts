import type { AuctionEvent, EventPublisher } from "../../application/ports.js";

/**
 * In-memory SSE hub (§3.2, §5.3): the real EventPublisher adapter. Domain
 * events are fanned out to the subscribers of their auction; viewer counts
 * are derived from the subscriber sets and broadcast as `viewers` events.
 */
export interface SseEventSink {
  /** Returns false when the underlying connection is gone. */
  send(event: string, data: unknown): boolean;
}

export class SseHub implements EventPublisher {
  private readonly rooms = new Map<string, Set<SseEventSink>>();

  publish(event: AuctionEvent): void {
    this.broadcast(event.auctionId, event.type, event.data);
  }

  subscribe(auctionId: string, sink: SseEventSink): () => void {
    let sinks = this.rooms.get(auctionId);
    if (!sinks) {
      sinks = new Set();
      this.rooms.set(auctionId, sinks);
    }
    sinks.add(sink);

    return () => {
      const room = this.rooms.get(auctionId);
      if (!room) return;
      room.delete(sink);
      if (room.size === 0) {
        this.rooms.delete(auctionId);
      }
    };
  }

  viewerCount(auctionId: string): number {
    return this.rooms.get(auctionId)?.size ?? 0;
  }

  notifyViewersChanged(auctionId: string): void {
    this.broadcast(auctionId, "viewers", { viewers: this.viewerCount(auctionId) });
  }

  private broadcast(auctionId: string, event: string, data: unknown): void {
    const sinks = this.rooms.get(auctionId);
    if (!sinks) return;

    for (const sink of [...sinks]) {
      let sent = false;
      try {
        sent = sink.send(event, data);
      } catch {
        sent = false;
      }
      if (!sent) {
        sinks.delete(sink);
      }
    }
    if (sinks.size === 0) {
      this.rooms.delete(auctionId);
    }
  }
}
