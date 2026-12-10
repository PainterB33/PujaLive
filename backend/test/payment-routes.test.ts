import { describe, expect, it } from "vitest";
import { PaymentService } from "../src/application/payments.js";
import type { AuthService } from "../src/application/auth.js";
import type { AuctionPayment } from "../src/application/payments.js";
import type { PaymentRepository, PaymentTx } from "../src/application/payments.js";
import { FakePaymentGateway } from "../src/infrastructure/payments/fake-payment-gateway.js";
import { parseEnv } from "../src/config/env.js";
import { buildApp } from "../src/infrastructure/http/app.js";

const NOW = new Date("2026-12-10T12:00:00Z");

class InMemoryPaymentRepository implements PaymentRepository {
  readonly rows = new Map<string, AuctionPayment>();
  readonly recordedEvents = new Set<string>();

  getByAuctionId(): Promise<AuctionPayment | null> {
    return Promise.resolve(this.rows.values().next().value ?? null);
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

  attachCheckoutSession(): Promise<void> {
    return Promise.resolve();
  }

  expirePayment(): Promise<void> {
    return Promise.resolve();
  }
}

const BASE_TEST_ENV = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/pujalive_test",
  APP_BASE_URL: "http://localhost:3000",
  PAYMENT_PROVIDER: "fake",
  EMAIL_PROVIDER: "console",
  PHOTO_STORAGE: "local",
  LOCAL_UPLOAD_DIR: "./uploads",
};

function makeApp(repo: InMemoryPaymentRepository) {
  const gateway = new FakePaymentGateway({ checkoutUrlBase: "http://localhost:3000" });
  const service = new PaymentService({
    payments: repo,
    gateway,
    provider: "fake",
    appBaseUrl: "http://localhost:3000",
    clock: { now: () => NOW },
  });
  // Only the webhook/fake-checkout routes are exercised here; the pay route
  // needs a real session, so a stub auth that resolves anonymous is enough.
  const auth = {
    getUserByToken: () => Promise.resolve(null),
  } as unknown as AuthService;
  return buildApp({
    env: parseEnv(BASE_TEST_ENV),
    payments: { service, fakeGateway: gateway },
    auth,
  });
}

describe("POST /api/webhooks/stripe", () => {
  it("receives the raw body, verifies it and marks the payment paid", async () => {
    const repo = new InMemoryPaymentRepository();
    repo.rows.set("pay-1", {
      id: "pay-1",
      auctionId: "auction-1",
      winnerId: "user-winner",
      amount: 150000,
      status: "pending",
      provider: "fake",
      providerRef: null,
      dueAt: new Date(NOW.getTime() + 1000),
      auctionTitle: "Switch",
    });
    const app = await makeApp(repo);

    const body = JSON.stringify({
      id: "evt_route_1",
      type: "checkout.session.completed",
      sessionId: "cs_fake_1",
      paymentStatus: "paid",
      amountCop: 150000,
      currency: "cop",
      metadata: { payment_id: "pay-1", auction_id: "auction-1" },
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/stripe",
      headers: {
        "content-type": "application/json",
        "stripe-signature": "fake_sig",
      },
      payload: body,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, outcome: "processed" });
    expect(repo.rows.get("pay-1")?.status).toBe("paid");

    await app.close();
  });

  it("rejects a malformed body with INVALID_SIGNATURE", async () => {
    const app = await makeApp(new InMemoryPaymentRepository());

    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/stripe",
      headers: { "content-type": "application/json" },
      payload: "this is not json",
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: "INVALID_SIGNATURE" } });

    await app.close();
  });
});

describe("GET /api/payments/fake/:sessionId", () => {
  function seedPayment(repo: InMemoryPaymentRepository): void {
    repo.rows.set("pay-1", {
      id: "pay-1",
      auctionId: "auction-1",
      winnerId: "user-winner",
      amount: 150000,
      status: "pending",
      provider: "fake",
      providerRef: null,
      dueAt: new Date(NOW.getTime() + 1000),
      auctionTitle: "Switch",
    });
  }

  it("settles the payment and redirects to the success URL", async () => {
    const repo = new InMemoryPaymentRepository();
    seedPayment(repo);
    const gateway = new FakePaymentGateway({ checkoutUrlBase: "http://localhost:3000" });
    const session = await gateway.createCheckoutSession({
      paymentId: "pay-1",
      auctionId: "auction-1",
      amountCop: 150000,
      productName: "Switch",
      successUrl: "http://localhost:3000/auctions/auction-1?payment=success",
      cancelUrl: "http://localhost:3000/auctions/auction-1?payment=cancel",
    });

    const service = new PaymentService({
      payments: repo,
      gateway,
      provider: "fake",
      appBaseUrl: "http://localhost:3000",
      clock: { now: () => NOW },
    });
    const auth = {
      getUserByToken: () => Promise.resolve(null),
    } as unknown as AuthService;
    const app = await buildApp({
      env: parseEnv(BASE_TEST_ENV),
      payments: { service, fakeGateway: gateway },
      auth,
    });

    const res = await app.inject({
      method: "GET",
      url: `/api/payments/fake/${session.id}`,
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("http://localhost:3000/auctions/auction-1?payment=success");
    expect(repo.rows.get("pay-1")?.status).toBe("paid");

    await app.close();
  });

  it("redirects to the cancel URL without settling on ?result=cancel", async () => {
    const repo = new InMemoryPaymentRepository();
    seedPayment(repo);
    const gateway = new FakePaymentGateway({ checkoutUrlBase: "http://localhost:3000" });
    const session = await gateway.createCheckoutSession({
      paymentId: "pay-1",
      auctionId: "auction-1",
      amountCop: 150000,
      productName: "Switch",
      successUrl: "http://localhost:3000/auctions/auction-1?payment=success",
      cancelUrl: "http://localhost:3000/auctions/auction-1?payment=cancel",
    });

    const service = new PaymentService({
      payments: repo,
      gateway,
      provider: "fake",
      appBaseUrl: "http://localhost:3000",
      clock: { now: () => NOW },
    });
    const auth = {
      getUserByToken: () => Promise.resolve(null),
    } as unknown as AuthService;
    const app = await buildApp({
      env: parseEnv(BASE_TEST_ENV),
      payments: { service, fakeGateway: gateway },
      auth,
    });

    const res = await app.inject({
      method: "GET",
      url: `/api/payments/fake/${session.id}?result=cancel`,
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("http://localhost:3000/auctions/auction-1?payment=cancel");
    expect(repo.rows.get("pay-1")?.status).toBe("pending");

    await app.close();
  });

  it("returns 404 for an unknown fake session", async () => {
    const app = await makeApp(new InMemoryPaymentRepository());
    const res = await app.inject({ method: "GET", url: "/api/payments/fake/cs_fake_999" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
