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
 * The real adapter is the in-memory SSE hub; tests use a collector.
 */
export interface EventPublisher {
  publish(event: AuctionEvent): void;
}

/**
 * PaymentGateway port (§3.2, §5.4): hosted-checkout payments with test money.
 * The real adapter is Stripe; tests and E2E use the fake. No card data ever
 * reaches the application — only provider session ids and signed events.
 */
export interface CheckoutSessionRequest {
  /** Internal payment id, echoed back in webhook metadata (§5.4). */
  paymentId: string;
  auctionId: string;
  /** Integer COP pesos (RN-10). */
  amountCop: number;
  /** Product name shown on the hosted checkout page. */
  productName: string;
  successUrl: string;
  cancelUrl: string;
  /**
   * Latest acceptable payment moment (payment `due_at`, RN-09). Providers
   * with expiring checkout sessions should cap the session at this instant
   * so a late payment can never be captured after the payment expired.
   */
  expiresAt?: Date;
}

export interface CheckoutSession {
  /** Provider session id (e.g. Stripe `cs_...`). */
  id: string;
  /** Hosted checkout URL the browser is redirected to. */
  url: string;
}

/** Normalized provider event; the application never sees provider types. */
export interface PaymentWebhookEvent {
  /** Provider event id — idempotency key for `payment_events` (§5.4). */
  id: string;
  /** Provider event type, e.g. "checkout.session.completed". */
  type: string;
  /** Checkout session id when the event carries one. */
  sessionId: string | null;
  /** Provider payment status, e.g. "paid" | "unpaid" | "no_payment_required". */
  paymentStatus: string | null;
  /** Integer COP pesos, or null when the event has no payable amount. */
  amountCop: number | null;
  /** Lowercase ISO currency, e.g. "cop". */
  currency: string | null;
  /** Provider metadata echoed back (payment_id, auction_id). */
  metadata: Record<string, string>;
}

export interface PaymentGateway {
  createCheckoutSession(request: CheckoutSessionRequest): Promise<CheckoutSession>;
  /**
   * Verifies the provider signature over the raw request body and normalizes
   * the event. Async because thin-event providers (Stripe Events v2) must
   * fetch the related object after verification. Returns null when the
   * signature is missing or invalid — callers must treat null as "reject the
   * webhook" (§5.4, RNF-015).
   */
  parseWebhookEvent(
    rawBody: string,
    signatureHeader: string | undefined,
  ): Promise<PaymentWebhookEvent | null>;
}

/**
 * EmailSender port (§3.2, RF-013): transactional email, best effort. The real
 * adapter is Brevo over HTTPS; `console` is the local/test double. Callers
 * must treat failures as non-fatal — email never blocks the product flow.
 */
export interface EmailMessage {
  to: string;
  subject: string;
  /** Plain-text body; `html` is optional richer content. */
  text: string;
  html?: string;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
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
