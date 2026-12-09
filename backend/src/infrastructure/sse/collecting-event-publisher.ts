import type { AuctionEvent, EventPublisher } from "../../application/ports.js";

/**
 * In-memory EventPublisher (§3.2 fake adapter): collects every published
 * event so tests and local runs can assert on them. The real adapter — the
 * SSE hub — arrives in F3 and implements the same port.
 */
export class CollectingEventPublisher implements EventPublisher {
  readonly events: AuctionEvent[] = [];

  publish(event: AuctionEvent): void {
    this.events.push(event);
  }

  /** Events for one auction, oldest first. */
  forAuction(auctionId: string): AuctionEvent[] {
    return this.events.filter((event) => event.auctionId === auctionId);
  }
}
