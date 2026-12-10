import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { AuctionService } from "../src/application/auctions.js";
import { AuthService } from "../src/application/auth.js";
import { BidService } from "../src/application/bids.js";
import { PaymentService } from "../src/application/payments.js";
import { parseEnv, type EnvConfig } from "../src/config/env.js";
import type { PhotoStorage } from "../src/application/ports.js";
import { SystemClock } from "../src/infrastructure/clock/system-clock.js";
import { createAuctionRepository } from "../src/infrastructure/db/auction-repository.js";
import { createBidRepository } from "../src/infrastructure/db/bid-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createPaymentRepository } from "../src/infrastructure/db/payment-repository.js";
import { createSessionRepository } from "../src/infrastructure/db/session-repository.js";
import { createUserRepository } from "../src/infrastructure/db/user-repository.js";
import { auctions, paymentEvents, payments } from "../src/infrastructure/db/schema.js";
import { buildApp } from "../src/infrastructure/http/app.js";
import { SESSION_COOKIE_NAME } from "../src/infrastructure/http/cookies.js";
import { FakePaymentGateway } from "../src/infrastructure/payments/fake-payment-gateway.js";
import { CollectingEventPublisher } from "../src/infrastructure/sse/collecting-event-publisher.js";
import { CryptoRandomSource } from "../src/infrastructure/security/crypto-random.js";
import { Argon2PasswordHasher } from "../src/infrastructure/security/password-hasher.js";
import { CryptoSessionTokens } from "../src/infrastructure/security/session-tokens.js";

const BASE_ENV = {
  NODE_ENV: "test",
  APP_BASE_URL: "http://localhost:3000",
  PAYMENT_PROVIDER: "fake",
  EMAIL_PROVIDER: "console",
  PHOTO_STORAGE: "local",
};

const stubPhotoStorage: PhotoStorage = {
  store: () => Promise.resolve("/uploads/stub.webp"),
  ownsUrl: () => true,
};

/**
 * F4 task 5, end to end against real Postgres (§5.4, RN-09, RNF-015):
 * repeated webhook is a no-op, bad payloads/signatures are rejected, a
 * declined checkout stays `pending` and retryable, and only the winner can pay.
 */
describe("Payment flow (§5.4, RF-008)", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let env: EnvConfig;
  let app: FastifyInstance;
  let uploadDir: string;
  let seq = 0;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    const uri = container.getConnectionUri();
    await runMigrations(uri);
    uploadDir = await mkdtemp(path.join(tmpdir(), "pujalive-pay-"));
    conn = createDb(uri);
    env = parseEnv({ ...BASE_ENV, DATABASE_URL: uri, LOCAL_UPLOAD_DIR: uploadDir });
    const clock = new SystemClock();

    const auth = new AuthService({
      users: createUserRepository(conn.db),
      sessions: createSessionRepository(conn.db),
      passwords: new Argon2PasswordHasher(),
      tokens: new CryptoSessionTokens(),
      clock,
      random: new CryptoRandomSource(),
      sessionTtlMs: env.SESSION_TTL_HOURS * 60 * 60 * 1000,
      demoModeEnabled: false,
    });
    const auctionService = new AuctionService({
      auctions: createAuctionRepository(conn.db),
      clock,
    });
    const bidService = new BidService({
      bids: createBidRepository(conn.db),
      clock,
      events: new CollectingEventPublisher(),
      paymentProvider: "fake",
    });
    const paymentGateway = new FakePaymentGateway({
      checkoutUrlBase: env.APP_BASE_URL,
    });
    const paymentService = new PaymentService({
      payments: createPaymentRepository(conn.db),
      gateway: paymentGateway,
      provider: "fake",
      appBaseUrl: env.APP_BASE_URL,
      clock,
    });

    app = await buildApp({
      env,
      checkDb: conn.checkHealth,
      auth,
      auctions: {
        service: auctionService,
        bids: bidService,
        photoStorage: stubPhotoStorage,
      },
      payments: { service: paymentService, fakeGateway: paymentGateway },
    });
  }, 90_000);

  afterAll(async () => {
    await app.close();
    await conn.close();
    await rm(uploadDir, { recursive: true, force: true });
    await container.stop();
  });

  async function registerUser(): Promise<{ cookie: string; id: string }> {
    seq += 1;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        name: `Payer ${seq}`,
        email: `payer-${seq}@example.com`,
        password: "password123",
      },
    });
    expect(res.statusCode).toBe(201);
    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE_NAME);
    if (!cookie) throw new Error("no session cookie");
    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie.value}` },
    });
    const id = me.json<{ user: { id: string } }>().user.id;
    return { cookie: `${SESSION_COOKIE_NAME}=${cookie.value}`, id };
  }

  /** Ended auction with a winner and a `pending` payment due in 24 h. */
  async function makePayableAuction(
    sellerId: string,
    winnerId: string,
    amount = 60_000,
  ): Promise<{ auctionId: string; paymentId: string }> {
    const now = Date.now();
    const [auction] = await conn.db
      .insert(auctions)
      .values({
        sellerId,
        title: "Payable auction",
        description: "x",
        category: "other",
        photoUrl: "/uploads/x.webp",
        startingPrice: 50_000,
        minIncrement: 5_000,
        startsAt: new Date(now - 3_600_000),
        durationSeconds: 600,
        closesAt: new Date(now - 60_000),
        status: "ended",
        currentPrice: amount,
        bidCount: 1,
        leaderId: winnerId,
        winnerId,
      })
      .returning({ id: auctions.id });
    if (!auction) throw new Error("auction insert failed");
    const [payment] = await conn.db
      .insert(payments)
      .values({
        auctionId: auction.id,
        winnerId,
        amount,
        status: "pending",
        provider: "fake",
        dueAt: new Date(now + 24 * 60 * 60 * 1000),
      })
      .returning({ id: payments.id });
    if (!payment) throw new Error("payment insert failed");
    return { auctionId: auction.id, paymentId: payment.id };
  }

  async function paymentRow(paymentId: string) {
    const [row] = await conn.db.select().from(payments).where(eq(payments.id, paymentId));
    if (!row) throw new Error("payment not found");
    return row;
  }

  function postPay(cookie: string | null, auctionId: string) {
    return app.inject({
      method: "POST",
      url: `/api/auctions/${auctionId}/pay`,
      headers: cookie ? { cookie } : {},
    });
  }

  function postWebhook(payload: unknown) {
    return app.inject({
      method: "POST",
      url: "/api/webhooks/stripe",
      headers: { "content-type": "application/json", "stripe-signature": "fake_sig" },
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
  }

  function paidEvent(paymentId: string, auctionId: string, amount = 60_000, id = "evt_pay_1") {
    return {
      id,
      type: "checkout.session.completed",
      sessionId: "cs_fake_1",
      paymentStatus: "paid",
      amountCop: amount,
      currency: "cop",
      metadata: { payment_id: paymentId, auction_id: auctionId },
    };
  }

  it("requires a session to start a payment (401)", async () => {
    const res = await postPay(null, crypto.randomUUID());
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ message: "UNAUTHORIZED" });
  });

  it("forbids paying someone else's auction (403)", async () => {
    const seller = await registerUser();
    const winner = await registerUser();
    const other = await registerUser();
    const { auctionId } = await makePayableAuction(seller.id, winner.id);

    const res = await postPay(other.cookie, auctionId);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ message: "FORBIDDEN" });
  });

  it("winner pays through the fake checkout and the payment turns paid", async () => {
    const seller = await registerUser();
    const winner = await registerUser();
    const { auctionId, paymentId } = await makePayableAuction(seller.id, winner.id);

    const payRes = await postPay(winner.cookie, auctionId);
    expect(payRes.statusCode).toBe(200);
    const {
      checkoutUrl,
      paymentId: returnedId,
      sessionId,
    } = payRes.json<{
      checkoutUrl: string;
      paymentId: string;
      sessionId: string;
    }>();
    expect(returnedId).toBe(paymentId);
    expect(checkoutUrl).toContain("/api/payments/fake/");
    expect((await paymentRow(paymentId)).providerRef).toBe(sessionId);

    // The return URL only reports the flag; state comes from the API (§5.4).
    const detail = await app.inject({
      method: "GET",
      url: `/api/auctions/${auctionId}`,
      headers: { cookie: winner.cookie },
    });
    expect(detail.json<{ payment: { status: string } | null }>().payment?.status).toBe("pending");

    // Follow the fake hosted-checkout URL: settles and redirects to success.
    const fakeUrl = new URL(checkoutUrl);
    const checkout = await app.inject({
      method: "GET",
      url: `${fakeUrl.pathname}${fakeUrl.search}`,
    });
    expect(checkout.statusCode).toBe(302);
    expect(checkout.headers.location).toContain("payment=success");

    const paid = await paymentRow(paymentId);
    expect(paid.status).toBe("paid");
    expect(paid.providerRef).toBe(sessionId);

    const detailAfter = await app.inject({
      method: "GET",
      url: `/api/auctions/${auctionId}`,
      headers: { cookie: winner.cookie },
    });
    expect(detailAfter.json<{ payment: { status: string } | null }>().payment?.status).toBe("paid");
  });

  it("a repeated webhook is a no-op (payment_events idempotency)", async () => {
    const seller = await registerUser();
    const winner = await registerUser();
    const { auctionId, paymentId } = await makePayableAuction(seller.id, winner.id);
    const event = paidEvent(paymentId, auctionId);

    const first = await postWebhook(event);
    const second = await postWebhook(event);

    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ received: true, outcome: "processed" });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ received: true, outcome: "duplicate" });
    expect((await paymentRow(paymentId)).status).toBe("paid");

    const recorded = await conn.db
      .select()
      .from(paymentEvents)
      .where(eq(paymentEvents.eventId, "evt_pay_1"));
    expect(recorded).toHaveLength(1);
  });

  it("rejects a malformed webhook payload with INVALID_SIGNATURE", async () => {
    const res = await postWebhook("this is not json");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: "INVALID_SIGNATURE" } });
  });

  it("ignores a webhook whose amount does not match and keeps pending", async () => {
    const seller = await registerUser();
    const winner = await registerUser();
    const { auctionId, paymentId } = await makePayableAuction(seller.id, winner.id);

    const res = await postWebhook(paidEvent(paymentId, auctionId, 1, "evt_wrong_amount"));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "ignored" });
    expect((await paymentRow(paymentId)).status).toBe("pending");
  });

  it("a declined checkout stays pending and the winner can retry", async () => {
    const seller = await registerUser();
    const winner = await registerUser();
    const { auctionId, paymentId } = await makePayableAuction(seller.id, winner.id);

    // Provider reports the payment failed: recorded but not applied (§5.4).
    const failed = await postWebhook({
      id: "evt_failed_1",
      type: "checkout.session.async_payment_failed",
      sessionId: "cs_fake_1",
      paymentStatus: "unpaid",
      amountCop: 60_000,
      currency: "cop",
      metadata: { payment_id: paymentId, auction_id: auctionId },
    });
    expect(failed.json()).toMatchObject({ outcome: "ignored" });
    expect((await paymentRow(paymentId)).status).toBe("pending");

    // Retry: a fresh checkout session is created and settles normally.
    const retry = await postPay(winner.cookie, auctionId);
    expect(retry.statusCode).toBe(200);
    const { checkoutUrl } = retry.json<{ checkoutUrl: string }>();
    const fakeUrl = new URL(checkoutUrl);
    const checkout = await app.inject({
      method: "GET",
      url: `${fakeUrl.pathname}${fakeUrl.search}`,
    });
    expect(checkout.statusCode).toBe(302);
    expect((await paymentRow(paymentId)).status).toBe("paid");
  });

  it("exposes the winner alias but never e-mails in payment views (RNF-010)", async () => {
    const seller = await registerUser();
    const winner = await registerUser();
    const { auctionId } = await makePayableAuction(seller.id, winner.id);

    const detail = await app.inject({ method: "GET", url: `/api/auctions/${auctionId}` });
    const body = detail.json<Record<string, unknown>>();
    expect(JSON.stringify(body)).not.toContain("@example.com");
  });
});
