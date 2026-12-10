import Stripe from "stripe";
import type {
  AppLogger,
  CheckoutSession,
  CheckoutSessionRequest,
  PaymentGateway,
  PaymentWebhookEvent,
} from "../../application/ports.js";

/**
 * Minimal surface of a verified Stripe "thin event" notification (Events v2
 * payloads, `object: "v2.core.event"`). The payload carries no session data —
 * the related Checkout Session must be fetched through the API.
 */
export interface StripeThinNotification {
  id: string;
  /** e.g. "v1.checkout.session.completed". */
  type: string;
  fetchRelatedObject?(): Promise<unknown>;
}

/**
 * Minimal surface of the Stripe client used by this adapter, so tests can
 * inject a fake without network access.
 */
export interface StripeGatewayClient {
  checkout: {
    sessions: {
      create(
        params: Stripe.Checkout.SessionCreateParams,
      ): Promise<Pick<Stripe.Checkout.Session, "id" | "url">>;
    };
  };
  webhooks: {
    constructEvent(payload: string, header: string, secret: string): Stripe.Event;
  };
  /** Present on recent stripe-node versions; verifies + parses thin events. */
  parseEventNotification?(payload: string, header: string, secret: string): StripeThinNotification;
}

export interface StripePaymentGatewayConfig {
  secretKey: string;
  webhookSecret: string;
  /** Defaults to a real Stripe client; injectable for tests. */
  client?: StripeGatewayClient;
  /** RNF-015: logs why signature verification failed (never secrets). */
  logger?: AppLogger;
}

const asString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const asStringRecord = (value: unknown): Record<string, string> => {
  const record = asRecord(value);
  if (!record) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
};

/** True when the raw body is a Stripe Events v2 "thin" notification. */
function isThinEventPayload(rawBody: string): boolean {
  try {
    return asRecord(JSON.parse(rawBody))?.object === "v2.core.event";
  } catch {
    return false;
  }
}

/**
 * Maps a Stripe event to the provider-agnostic PaymentWebhookEvent.
 * Only `checkout.session.*` payloads carry the fields we normalize; other
 * event types come back with null fields and are ignored by the use case.
 */
export function normalizeStripeEvent(event: Stripe.Event): PaymentWebhookEvent {
  const object = asRecord(event.data?.object);
  const isCheckoutSession = object?.object === "checkout.session";

  // Stripe treats COP as a two-decimal currency: amount_total is in
  // centavos, so integer pesos = amount_total / 100 (Stripe currencies doc).
  const amountTotal = typeof object?.amount_total === "number" ? object.amount_total : null;
  const amountCop =
    amountTotal !== null && Number.isInteger(amountTotal / 100) ? amountTotal / 100 : null;

  return {
    id: event.id,
    type: event.type,
    sessionId: isCheckoutSession ? asString(object?.id) : null,
    paymentStatus: isCheckoutSession ? asString(object?.payment_status) : null,
    amountCop,
    currency: isCheckoutSession ? (asString(object?.currency)?.toLowerCase() ?? null) : null,
    metadata: isCheckoutSession ? asStringRecord(object?.metadata) : {},
  };
}

/**
 * Stripe adapter (§5.4): hosted Checkout in COP, webhook signature verified
 * with the endpoint secret. Test-mode keys only — enforced by env config.
 */
// Stripe Checkout sessions may expire 30 min to 24 h after creation; outside
// that window the API rejects `expires_at`, so the requested instant is clamped.
const SESSION_MIN_TTL_MS = 30 * 60_000;
const SESSION_MAX_TTL_MS = 24 * 60 * 60_000;

export class StripePaymentGateway implements PaymentGateway {
  private readonly client: StripeGatewayClient;

  constructor(private readonly config: StripePaymentGatewayConfig) {
    this.client = config.client ?? new Stripe(config.secretKey);
  }

  async createCheckoutSession(request: CheckoutSessionRequest): Promise<CheckoutSession> {
    const metadata = {
      payment_id: request.paymentId,
      auction_id: request.auctionId,
    };
    const nowMs = Date.now();
    const desiredMs = request.expiresAt?.getTime() ?? nowMs + SESSION_MAX_TTL_MS;
    const expiresMs = Math.min(
      Math.max(desiredMs, nowMs + SESSION_MIN_TTL_MS),
      nowMs + SESSION_MAX_TTL_MS,
    );
    const session = await this.client.checkout.sessions.create({
      mode: "payment",
      client_reference_id: request.paymentId,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "cop",
            // COP is two-decimal on Stripe: minor units = centavos.
            unit_amount: request.amountCop * 100,
            product_data: { name: request.productName },
          },
        },
      ],
      metadata,
      payment_intent_data: { metadata },
      success_url: request.successUrl,
      cancel_url: request.cancelUrl,
      expires_at: Math.floor(expiresMs / 1000),
    });

    if (!session.url) {
      throw new Error("Stripe checkout session created without a url");
    }
    return { id: session.id, url: session.url };
  }

  async parseWebhookEvent(
    rawBody: string,
    signatureHeader: string | undefined,
  ): Promise<PaymentWebhookEvent | null> {
    if (!signatureHeader) {
      this.config.logger?.warn(
        { event: "payment.webhook_rejected", reason: "missing_signature_header" },
        "webhook rejected: missing stripe-signature header",
      );
      return null;
    }
    try {
      // Stripe Events v2 endpoints deliver thin notifications
      // (`object: "v2.core.event"`); classic endpoints deliver the full event.
      if (isThinEventPayload(rawBody)) {
        return await this.parseThinEvent(rawBody, signatureHeader);
      }
      const event = this.client.webhooks.constructEvent(
        rawBody,
        signatureHeader,
        this.config.webhookSecret,
      );
      return normalizeStripeEvent(event);
    } catch (error) {
      // Missing/invalid signature, thin-event fetch failure or malformed
      // payload: never trust it (§5.4). The Stripe error message names the
      // cause without exposing secrets — safe to log.
      this.config.logger?.warn(
        {
          event: "payment.webhook_rejected",
          reason: "signature_verification_failed",
          error: error instanceof Error ? error.message : String(error),
        },
        "webhook rejected: signature verification failed",
      );
      return null;
    }
  }

  /**
   * Verifies a thin-event signature, then resolves the related Checkout
   * Session through the API. Only `checkout.session.*` types trigger the
   * extra call — everything else normalizes to an ignored event.
   */
  private async parseThinEvent(
    rawBody: string,
    signatureHeader: string,
  ): Promise<PaymentWebhookEvent | null> {
    if (!this.client.parseEventNotification) return null;
    const notification = this.client.parseEventNotification(
      rawBody,
      signatureHeader,
      this.config.webhookSecret,
    );
    // Thin types are namespaced ("v1.checkout.session.completed"); the use
    // case speaks the classic names.
    const type = notification.type.startsWith("v1.")
      ? notification.type.slice(3)
      : notification.type;

    if (
      !type.startsWith("checkout.session.") ||
      typeof notification.fetchRelatedObject !== "function"
    ) {
      return {
        id: notification.id,
        type,
        sessionId: null,
        paymentStatus: null,
        amountCop: null,
        currency: null,
        metadata: {},
      };
    }

    const session = await notification.fetchRelatedObject();
    // A Checkout Session has the same shape as `event.data.object` in the
    // classic format, so the existing normalizer applies unchanged.
    return normalizeStripeEvent({
      id: notification.id,
      type,
      data: { object: session },
    } as unknown as Stripe.Event);
  }
}
