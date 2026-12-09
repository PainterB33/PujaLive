import type { AuctionEvent, EventPublisher } from "../../application/ports.js";

/**
 * No-op EventPublisher used until the SSE hub lands in F3: domain events are
 * still emitted after commit, they just have no subscribers yet. Do NOT use
 * the collecting adapter here — it would grow memory without bound.
 */
export class NullEventPublisher implements EventPublisher {
  publish(_event: AuctionEvent): void {
    // Intentionally empty.
  }
}
