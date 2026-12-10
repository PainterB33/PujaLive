import { describe, expect, it } from "vitest";
import {
  PaymentService,
  type AuctionPayment,
  type PaymentRepository,
  type PaymentServiceDeps,
  type PaymentTx,
} from "../src/application/payments.js";
import { FakePaymentGateway } from "../src/infrastructure/payments/fake-payment-gateway.js";

const NOW = new Date("2026-12-10T12:00:00Z");
const WINNER_ID = "user-winner";
const OTHER_ID = "user-other";
const AUCTION_ID = "auction-1";

function makePayment(overrides: Partial<AuctionPayment> = {}): AuctionPayment {
  return {
    id: "pay-1",
    auctionId: AUCTION_ID,
    winnerId: WINNER_ID,
    amount: 150000,
    status: "pending",
    provider: "fake",
    providerRef: null,
    dueAt: new Date(NOW.getTime() + 24 * 60 * 60 * 1000),
    auctionTitle: "Nintendo Switch",
    ...overrides,
  };
}

/** In-memory PaymentRepository: same semantics as the Postgres adapter. */
class InMemoryPaymentRepository implements PaymentRepository {
  readonly rows = new Map<string, AuctionPayment>();
  readonly recordedEvents = new Set<string>();

  seed(payment: AuctionPayment): void {
    this.rows.set(payment.id, payment);
  }

  getByAuctionId(auctionId: string): Promise<AuctionPayment | null> {
    for (const row of this.rows.values()) {
      if (row.auctionId === auctionId) return Promise.resolve(row);
    }
    return Promise.resolve(null);
  }

  withPaymentTx<T>(fn: (tx: PaymentTx) => Promise<T>): Promise<T> {
    const tx: PaymentTx = {
      getPaymentById: (id) => Promise.resolve(this.rows.get(id) ?? null),
      recordEvent: (provider, eventId) => {
        const key = `${provider}|${eventId}`;
        if (this.recordedEvents.has(key)) return Promise.resolve(false);
        this.recordedEvents.add(key);
        return Promise.resolve(true);
      },
      markPaid: (paymentId, providerRef) => {
        const row = this.rows.get(paymentId);
        if (row?.status === "pending") {
          row.status = "paid";
          if (providerRef) row.providerRef = providerRef;
        }
        return Promise.resolve();
      },
    };
    return fn(tx);
  }

  attachCheckoutSession(paymentId: string, sessionId: string): Promise<void> {
    const row = this.rows.get(paymentId);
    if (row?.status === "pending") row.providerRef = sessionId;
    return Promise.resolve();
  }

  expirePayment(paymentId: string): Promise<void> {
    const row = this.rows.get(paymentId);
    if (row?.status === "pending") row.status = "expired";
    return Promise.resolve();
  }
}

function makeService(
  repo: InMemoryPaymentRepository,
  logger?: PaymentServiceDeps["logger"],
  gateway = new FakePaymentGateway({ checkoutUrlBase: "https://app.test" }),
) {
  return new PaymentService({
    payments: repo,
    gateway,
    provider: "fake",
    appBaseUrl: "https://app.test",
    clock: { now: () => NOW },
    logger,
  });
}

function webhookBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: "evt_1",
    type: "checkout.session.completed",
    sessionId: "cs_fake_1",
    paymentStatus: "paid",
    amountCop: 150000,
    currency: "cop",
    metadata: { payment_id: "pay-1", auction_id: AUCTION_ID },
    ...overrides,
  });
}

describe("PaymentService.pay", () => {
  it("returns a checkout URL for the winner and stores the session ref", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment());
    const gateway = new FakePaymentGateway({ checkoutUrlBase: "https://app.test" });
    const service = makeService(repo, undefined, gateway);

    const result = await service.pay(WINNER_ID, AUCTION_ID);

    expect(result.paymentId).toBe("pay-1");
    expect(result.checkoutUrl).toContain("/api/payments/fake/");
    expect(repo.rows.get("pay-1")?.providerRef).toBe(result.sessionId);

    // The checkout session is capped at due_at so it cannot outlive RN-09.
    const session = gateway.getCheckoutSession(result.sessionId);
    expect(session?.expiresAt).toEqual(repo.rows.get("pay-1")?.dueAt);
  });

  it("rejects a non-winner with FORBIDDEN", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment());
    const service = makeService(repo);

    await expect(service.pay(OTHER_ID, AUCTION_ID)).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });
  });

  it("rejects an unknown auction with PAYMENT_NOT_FOUND", async () => {
    const service = makeService(new InMemoryPaymentRepository());
    await expect(service.pay(WINNER_ID, "nope")).rejects.toMatchObject({
      code: "PAYMENT_NOT_FOUND",
      statusCode: 404,
    });
  });

  it("expires an overdue pending payment and rejects with PAYMENT_EXPIRED", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment({ dueAt: new Date(NOW.getTime() - 1000) }));
    const service = makeService(repo);

    await expect(service.pay(WINNER_ID, AUCTION_ID)).rejects.toMatchObject({
      code: "PAYMENT_EXPIRED",
      statusCode: 410,
    });
    expect(repo.rows.get("pay-1")?.status).toBe("expired");
  });

  it("rejects an already paid payment", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment({ status: "paid" }));
    const service = makeService(repo);

    await expect(service.pay(WINNER_ID, AUCTION_ID)).rejects.toMatchObject({
      code: "PAYMENT_ALREADY_PAID",
      statusCode: 409,
    });
  });
});

describe("PaymentService.handleWebhook", () => {
  it("marks a matching paid event as processed", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment());
    const service = makeService(repo);

    const outcome = await service.handleWebhook(webhookBody(), "sig");

    expect(outcome).toBe("processed");
    const payment = repo.rows.get("pay-1");
    expect(payment?.status).toBe("paid");
    expect(payment?.providerRef).toBe("cs_fake_1");
    expect(repo.recordedEvents.has("fake|evt_1")).toBe(true);
  });

  it("treats a repeated event as duplicate without reprocessing", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment());
    const service = makeService(repo);

    await service.handleWebhook(webhookBody(), "sig");
    const second = await service.handleWebhook(webhookBody(), "sig");

    expect(second).toBe("duplicate");
    expect(repo.recordedEvents.size).toBe(1);
  });

  it("ignores events whose amount does not match the payment", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment());
    const service = makeService(repo);

    const outcome = await service.handleWebhook(webhookBody({ amountCop: 1 }), "sig");

    expect(outcome).toBe("ignored");
    expect(repo.rows.get("pay-1")?.status).toBe("pending");
    // Still recorded: the provider stops retrying a verified event.
    expect(repo.recordedEvents.has("fake|evt_1")).toBe(true);
  });

  it("ignores events with wrong currency or auction metadata", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment());
    const service = makeService(repo);

    expect(await service.handleWebhook(webhookBody({ currency: "usd" }), "sig")).toBe("ignored");
    expect(
      await service.handleWebhook(
        webhookBody({ id: "evt_2", metadata: { payment_id: "pay-1", auction_id: "other" } }),
        "sig",
      ),
    ).toBe("ignored");
    expect(repo.rows.get("pay-1")?.status).toBe("pending");
  });

  it("ignores non-paid event types and unknown payments", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment());
    const service = makeService(repo);

    expect(
      await service.handleWebhook(webhookBody({ type: "checkout.session.expired" }), "sig"),
    ).toBe("ignored");
    expect(
      await service.handleWebhook(
        webhookBody({ id: "evt_3", metadata: { payment_id: "ghost", auction_id: AUCTION_ID } }),
        "sig",
      ),
    ).toBe("ignored");
    expect(repo.rows.get("pay-1")?.status).toBe("pending");
  });

  it("rejects malformed payloads", async () => {
    const service = makeService(new InMemoryPaymentRepository());
    expect(await service.handleWebhook("not json", "sig")).toBe("rejected");
    expect(await service.handleWebhook("{}", "sig")).toBe("rejected");
  });
});

describe("payment records (RNF-015)", () => {
  function fakeLogger() {
    const entries: { level: string; fields: Record<string, unknown>; message: string }[] = [];
    return {
      entries,
      logger: {
        info: (fields: Record<string, unknown>, message: string) =>
          entries.push({ level: "info", fields, message }),
        warn: (fields: Record<string, unknown>, message: string) =>
          entries.push({ level: "warn", fields, message }),
        error: (fields: Record<string, unknown>, message: string) =>
          entries.push({ level: "error", fields, message }),
      },
    };
  }

  it("logs payment.checkout_created with ids on a successful pay", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment());
    const { logger, entries } = fakeLogger();
    const service = makeService(repo, logger);

    const result = await service.pay(WINNER_ID, AUCTION_ID);

    const record = entries.find((e) => e.fields.event === "payment.checkout_created");
    expect(record?.level).toBe("info");
    expect(record?.fields).toMatchObject({
      paymentId: "pay-1",
      auctionId: AUCTION_ID,
      winnerId: WINNER_ID,
      sessionId: result.sessionId,
    });
  });

  it("logs payment.rejected with the reason code when pay is refused", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment());
    const { logger, entries } = fakeLogger();
    const service = makeService(repo, logger);

    await expect(service.pay(OTHER_ID, AUCTION_ID)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    const record = entries.find((e) => e.fields.event === "payment.rejected");
    expect(record?.level).toBe("warn");
    expect(record?.fields).toMatchObject({
      auctionId: AUCTION_ID,
      userId: OTHER_ID,
      code: "FORBIDDEN",
    });
    for (const key of Object.keys(record?.fields ?? {})) {
      expect(["password", "token", "cookie", "email", "authorization"]).not.toContain(key);
    }
  });

  it("logs payment.webhook with paymentId and outcome for processed events", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.seed(makePayment());
    const { logger, entries } = fakeLogger();
    const service = makeService(repo, logger);

    await service.handleWebhook(webhookBody(), "sig");

    const record = entries.find((e) => e.fields.event === "payment.webhook");
    expect(record?.fields).toMatchObject({
      eventId: "evt_1",
      paymentId: "pay-1",
      outcome: "processed",
    });
  });

  it("logs payment.webhook_rejected when the signature check fails", async () => {
    const { logger, entries } = fakeLogger();
    const service = makeService(new InMemoryPaymentRepository(), logger);

    await service.handleWebhook("not json", "sig");

    const record = entries.find((e) => e.fields.event === "payment.webhook_rejected");
    expect(record?.level).toBe("warn");
    expect(record?.fields).toMatchObject({ provider: "fake" });
  });
});
