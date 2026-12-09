/**
 * Application ports (§3.2): interfaces implemented by infrastructure adapters.
 * The application layer depends only on these contracts, never on frameworks
 * or Node built-ins.
 */

export interface Clock {
  now(): Date;
}

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(passwordHash: string, password: string): Promise<boolean>;
}

/** Issues opaque session tokens; only the SHA-256 hash is ever persisted. */
export interface SessionTokens {
  issue(): { token: string; tokenHash: string };
  hash(token: string): string;
}

export interface RandomSource {
  /** Uniform integer in [0, maxExclusive). */
  int(maxExclusive: number): number;
}

/** A photo already validated and re-encoded by the photo pipeline (§5.5). */
export interface ProcessedPhoto {
  data: Uint8Array<ArrayBuffer>;
  contentType: "image/webp";
}

/**
 * Photo storage port (§3.2, RNF-005): persists processed photos and returns
 * the public URL stored in `auctions.photo_url`.
 */
export interface PhotoStorage {
  store(photo: ProcessedPhoto): Promise<string>;
  /** Whether `url` was produced by this storage (used when keeping a photo on edit). */
  ownsUrl(url: string): boolean;
}

/** Domain events published after a transaction commits (§5.1 step 6, §3.3). */
export interface AuctionEvent {
  type: "bid" | "status";
  auctionId: string;
  data: Record<string, unknown>;
}

/**
 * EventPublisher port (§3.2): fans domain events out to live subscribers.
 * The real adapter is the in-memory SSE hub (F3); tests use a collector.
 */
export interface EventPublisher {
  publish(event: AuctionEvent): void;
}

/**
 * Minimal structured logger port (§5.6). The Fastify/pino logger satisfies
 * it; callers must only pass ids, codes and non-sensitive fields — never
 * passwords, tokens, cookies or e-mails (RNF-015).
 */
export interface AppLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}
