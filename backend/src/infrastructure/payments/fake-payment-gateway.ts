import type {
  CheckoutSession,
  CheckoutSessionRequest,
  PaymentGateway,
  PaymentWebhookEvent,
} from "../../application/ports.js";

interface StoredCheckoutSession extends CheckoutSessionRequest {
  id: string;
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

/**
 * Fake PaymentGateway for tests, load tests and E2E (§3.2). Checkout URLs
 * point back at this same app (`<base>/api/payments/fake/<sessionId>`), which
 * a later task wires to a "pay now" endpoint. Webhooks are plain JSON bodies
 * — no signature — since this adapter never runs against real money.
 */
export class FakePaymentGateway implements PaymentGateway {
  private counter = 0;
  private readonly sessions = new Map<string, StoredCheckoutSession>();

  constructor(private readonly options: { checkoutUrlBase: string }) {}

  createCheckoutSession(request: CheckoutSessionRequest): Promise<CheckoutSession> {
    const id = `cs_fake_${++this.counter}`;
    this.sessions.set(id, { ...request, id });
    return Promise.resolve({
      id,
      url: `${this.options.checkoutUrlBase}/api/payments/fake/${id}`,
    });
  }

  /** Read access for the fake checkout route/tests (not part of the port). */
  getCheckoutSession(id: string): StoredCheckoutSession | undefined {
    return this.sessions.get(id);
  }

  parseWebhookEvent(
    rawBody: string,
    _signatureHeader: string | undefined,
  ): Promise<PaymentWebhookEvent | null> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return Promise.resolve(null);
    }
    const record = asRecord(parsed);
    const id = asString(record?.id);
    const type = asString(record?.type);
    if (!record || !id || !type) return Promise.resolve(null);

    const amountCop = record.amountCop;
    return Promise.resolve({
      id,
      type,
      sessionId: asString(record.sessionId),
      paymentStatus: asString(record.paymentStatus),
      amountCop: typeof amountCop === "number" ? amountCop : null,
      currency: asString(record.currency)?.toLowerCase() ?? null,
      metadata: asStringRecord(record.metadata),
    });
  }
}
