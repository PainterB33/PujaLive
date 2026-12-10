import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { FakePaymentGateway } from "../src/infrastructure/payments/fake-payment-gateway.js";
import {
  normalizeStripeEvent,
  StripePaymentGateway,
  type StripeGatewayClient,
} from "../src/infrastructure/payments/stripe-payment-gateway.js";
import type { CheckoutSessionRequest } from "../src/application/ports.js";

const request: CheckoutSessionRequest = {
  paymentId: "pay_123",
  auctionId: "auc_456",
  amountCop: 150000,
  productName: "Nintendo Switch",
  successUrl: "https://app.example/pay/ok",
  cancelUrl: "https://app.example/pay/cancel",
};

describe("FakePaymentGateway", () => {
  it("creates a checkout session and stores it", async () => {
    const gateway = new FakePaymentGateway({ checkoutUrlBase: "https://app.example" });
    const session = await gateway.createCheckoutSession(request);

    expect(session.id).toBe("cs_fake_1");
    expect(session.url).toBe("https://app.example/api/payments/fake/cs_fake_1");
    expect(gateway.getCheckoutSession(session.id)).toMatchObject({
      paymentId: "pay_123",
      amountCop: 150000,
    });
  });

  it("parses a JSON webhook event", async () => {
    const gateway = new FakePaymentGateway({ checkoutUrlBase: "https://app.example" });
    const body = JSON.stringify({
      id: "evt_1",
      type: "checkout.session.completed",
      sessionId: "cs_fake_1",
      paymentStatus: "paid",
      amountCop: 150000,
      currency: "COP",
      metadata: { payment_id: "pay_123", auction_id: "auc_456" },
    });

    const event = await gateway.parseWebhookEvent(body, undefined);
    expect(event).toMatchObject({
      id: "evt_1",
      type: "checkout.session.completed",
      sessionId: "cs_fake_1",
      paymentStatus: "paid",
      amountCop: 150000,
      currency: "cop",
      metadata: { payment_id: "pay_123", auction_id: "auc_456" },
    });
  });

  it("rejects malformed webhook bodies", async () => {
    const gateway = new FakePaymentGateway({ checkoutUrlBase: "https://app.example" });
    expect(await gateway.parseWebhookEvent("not json", undefined)).toBeNull();
    expect(await gateway.parseWebhookEvent("{}", undefined)).toBeNull();
    expect(await gateway.parseWebhookEvent(JSON.stringify({ id: "evt" }), undefined)).toBeNull();
  });
});

const stripeEvent = (object: Record<string, unknown>, type = "checkout.session.completed") =>
  ({
    id: "evt_1",
    type,
    data: { object },
  }) as unknown as Stripe.Event;

const sessionObject = {
  object: "checkout.session",
  id: "cs_test_1",
  payment_status: "paid",
  amount_total: 15000000, // centavos → 150000 COP
  currency: "COP",
  metadata: { payment_id: "pay_123", auction_id: "auc_456" },
};

describe("normalizeStripeEvent", () => {
  it("normalizes a completed checkout session", () => {
    const event = normalizeStripeEvent(stripeEvent(sessionObject));
    expect(event).toEqual({
      id: "evt_1",
      type: "checkout.session.completed",
      sessionId: "cs_test_1",
      paymentStatus: "paid",
      amountCop: 150000,
      currency: "cop",
      metadata: { payment_id: "pay_123", auction_id: "auc_456" },
    });
  });

  it("returns null fields for non-session events", () => {
    const event = normalizeStripeEvent(
      stripeEvent({ object: "payment_intent", id: "pi_1" }, "payment_intent.succeeded"),
    );
    expect(event.sessionId).toBeNull();
    expect(event.amountCop).toBeNull();
    expect(event.metadata).toEqual({});
  });

  it("returns null amountCop when it is not whole pesos", () => {
    const event = normalizeStripeEvent(stripeEvent({ ...sessionObject, amount_total: 15000050 }));
    expect(event.amountCop).toBeNull();
  });
});

describe("StripePaymentGateway", () => {
  type CreateFn = StripeGatewayClient["checkout"]["sessions"]["create"];
  type ConstructFn = StripeGatewayClient["webhooks"]["constructEvent"];

  const makeClient = (overrides?: {
    create?: CreateFn;
    constructEvent?: ConstructFn;
    parseEventNotification?: StripeGatewayClient["parseEventNotification"];
  }): StripeGatewayClient => {
    const create: CreateFn =
      overrides?.create ??
      (() =>
        Promise.resolve({
          id: "cs_test_1",
          url: "https://checkout.stripe.com/pay/cs_test_1",
        }));
    const constructEvent: ConstructFn =
      overrides?.constructEvent ?? (() => stripeEvent(sessionObject));
    return {
      checkout: { sessions: { create } },
      webhooks: { constructEvent },
      parseEventNotification: overrides?.parseEventNotification,
    };
  };

  const gateway = (client: StripeGatewayClient) =>
    new StripePaymentGateway({
      secretKey: "sk_test_x",
      webhookSecret: "whsec_x",
      client,
    });

  it("creates a hosted checkout session in COP", async () => {
    const create = vi.fn<CreateFn>(() =>
      Promise.resolve({
        id: "cs_test_1",
        url: "https://checkout.stripe.com/pay/cs_test_1",
      }),
    );
    const client = makeClient({ create });

    const session = await gateway(client).createCheckoutSession(request);

    expect(session).toEqual({
      id: "cs_test_1",
      url: "https://checkout.stripe.com/pay/cs_test_1",
    });
    const params = create.mock.calls[0]?.[0];
    expect(params).toMatchObject({
      mode: "payment",
      client_reference_id: "pay_123",
      success_url: request.successUrl,
      cancel_url: request.cancelUrl,
      metadata: { payment_id: "pay_123", auction_id: "auc_456" },
    });
    expect(params?.line_items?.[0]).toMatchObject({
      quantity: 1,
      price_data: { currency: "cop", unit_amount: 15000000 },
    });
    // No expiresAt requested → Stripe's default 24 h window.
    expect(params?.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000) + 23 * 3600);
  });

  it("caps expires_at at the payment due date", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
      const dueAt = new Date("2026-12-11T10:00:00Z"); // 22 h ahead, inside the window
      const create = vi.fn<CreateFn>(() =>
        Promise.resolve({ id: "cs_test_1", url: "https://checkout.stripe.com/x" }),
      );
      const client = makeClient({ create });

      await gateway(client).createCheckoutSession({ ...request, expiresAt: dueAt });

      expect(create.mock.calls[0]?.[0]?.expires_at).toBe(Math.floor(dueAt.getTime() / 1000));
    } finally {
      vi.useRealTimers();
    }
  });

  it("clamps expires_at to Stripe's 30-minute minimum", async () => {
    vi.useFakeTimers();
    try {
      const now = new Date("2026-12-10T12:00:00Z");
      vi.setSystemTime(now);
      const create = vi.fn<CreateFn>(() =>
        Promise.resolve({ id: "cs_test_1", url: "https://checkout.stripe.com/x" }),
      );
      const client = makeClient({ create });

      // due_at in 5 min: Stripe cannot expire sooner than 30 min → clamped.
      await gateway(client).createCheckoutSession({
        ...request,
        expiresAt: new Date(now.getTime() + 5 * 60_000),
      });

      expect(create.mock.calls[0]?.[0]?.expires_at).toBe(
        Math.floor((now.getTime() + 30 * 60_000) / 1000),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws when Stripe returns no checkout url", async () => {
    const client = makeClient({
      create: vi.fn<CreateFn>(() => Promise.resolve({ id: "cs_test_1", url: null })),
    });
    await expect(gateway(client).createCheckoutSession(request)).rejects.toThrow("without a url");
  });

  it("parses a webhook event with a valid signature", async () => {
    const constructEvent = vi.fn<ConstructFn>(() => stripeEvent(sessionObject));
    const client = makeClient({ constructEvent });

    const event = await gateway(client).parseWebhookEvent('{"id":"evt_1"}', "sig_header");

    expect(constructEvent).toHaveBeenCalledWith('{"id":"evt_1"}', "sig_header", "whsec_x");
    expect(event).toMatchObject({ id: "evt_1", sessionId: "cs_test_1", amountCop: 150000 });
  });

  it("rejects webhooks with missing or invalid signatures", async () => {
    const constructEvent = vi.fn<ConstructFn>(() => {
      throw new Error("No signatures found matching the expected signature");
    });
    const client = makeClient({ constructEvent });

    expect(await gateway(client).parseWebhookEvent("{}", "bad_sig")).toBeNull();
    expect(await gateway(client).parseWebhookEvent("{}", undefined)).toBeNull();
  });

  it("resolves a thin event (Events v2) via fetchRelatedObject", async () => {
    const thinPayload = JSON.stringify({
      id: "evt_thin_1",
      object: "v2.core.event",
      type: "v1.checkout.session.completed",
      related_object: { id: "cs_test_1", type: "checkout.session" },
    });
    const fetchRelatedObject = vi.fn(() => Promise.resolve(sessionObject));
    const parseEventNotification = vi.fn(() => ({
      id: "evt_thin_1",
      type: "v1.checkout.session.completed",
      fetchRelatedObject,
    }));
    const client = makeClient({
      // constructEvent must NOT be used for thin payloads.
      constructEvent: vi.fn<ConstructFn>(() => {
        throw new Error("thin event notification");
      }),
      parseEventNotification,
    });

    const event = await gateway(client).parseWebhookEvent(thinPayload, "sig_header");

    expect(parseEventNotification).toHaveBeenCalledWith(thinPayload, "sig_header", "whsec_x");
    expect(fetchRelatedObject).toHaveBeenCalledOnce();
    expect(event).toMatchObject({
      id: "evt_thin_1",
      type: "checkout.session.completed",
      sessionId: "cs_test_1",
      paymentStatus: "paid",
      amountCop: 150000,
      currency: "cop",
      metadata: { payment_id: "pay_123", auction_id: "auc_456" },
    });
  });

  it("does not fetch the related object for non-checkout thin events", async () => {
    const thinPayload = JSON.stringify({
      id: "evt_thin_2",
      object: "v2.core.event",
      type: "v1.charge.succeeded",
      related_object: { id: "ch_1", type: "charge" },
    });
    const fetchRelatedObject = vi.fn(() => Promise.resolve({}));
    const client = makeClient({
      parseEventNotification: vi.fn(() => ({
        id: "evt_thin_2",
        type: "v1.charge.succeeded",
        fetchRelatedObject,
      })),
    });

    const event = await gateway(client).parseWebhookEvent(thinPayload, "sig_header");

    expect(fetchRelatedObject).not.toHaveBeenCalled();
    expect(event).toMatchObject({ id: "evt_thin_2", type: "charge.succeeded" });
    expect(event?.amountCop).toBeNull();
  });
});

/**
 * Real `constructEvent` from the stripe SDK — signature verification is local
 * crypto, no network needed. Guards the exact production code path.
 */
describe("StripePaymentGateway real signature verification", () => {
  const secret = "whsec_test_secret";
  const payload = JSON.stringify({
    id: "evt_real_1",
    type: "checkout.session.completed",
    data: { object: sessionObject },
  });

  function sign(body: string, signingSecret: string, timestamp = Math.floor(Date.now() / 1000)) {
    const v1 = createHmac("sha256", signingSecret).update(`${timestamp}.${body}`).digest("hex");
    return `t=${timestamp},v1=${v1}`;
  }

  function realGateway(logger?: ConstructorParameters<typeof StripePaymentGateway>[0]["logger"]) {
    return new StripePaymentGateway({ secretKey: "sk_test_x", webhookSecret: secret, logger });
  }

  it("accepts a correctly signed payload", async () => {
    const event = await realGateway().parseWebhookEvent(payload, sign(payload, secret));
    expect(event).toMatchObject({ id: "evt_real_1", sessionId: "cs_test_1", amountCop: 150000 });
  });

  it("rejects a payload signed with a different secret and logs the reason", async () => {
    const entries: { fields: Record<string, unknown> }[] = [];
    const logger = {
      info: () => {},
      warn: (fields: Record<string, unknown>) => entries.push({ fields }),
      error: () => {},
    };
    const event = await realGateway(logger).parseWebhookEvent(
      payload,
      sign(payload, "whsec_wrong"),
    );

    expect(event).toBeNull();
    expect(entries[0]?.fields).toMatchObject({ reason: "signature_verification_failed" });
    expect(String(entries[0]?.fields.error)).toContain("signature");
  });

  it("rejects a tampered payload even with a valid signature for the original", async () => {
    const header = sign(payload, secret);
    const tampered = payload.replace("evt_real_1", "evt_fake_9");
    expect(await realGateway().parseWebhookEvent(tampered, header)).toBeNull();
  });
});
