import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { AuctionService } from "../src/application/auctions.js";
import { AuthService } from "../src/application/auth.js";
import { BidService } from "../src/application/bids.js";
import { parseEnv, type EnvConfig } from "../src/config/env.js";
import type { PhotoStorage } from "../src/application/ports.js";
import { SystemClock } from "../src/infrastructure/clock/system-clock.js";
import { createAuctionRepository } from "../src/infrastructure/db/auction-repository.js";
import { createBidRepository } from "../src/infrastructure/db/bid-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createSessionRepository } from "../src/infrastructure/db/session-repository.js";
import { createUserRepository } from "../src/infrastructure/db/user-repository.js";
import { auctions } from "../src/infrastructure/db/schema.js";
import { buildApp } from "../src/infrastructure/http/app.js";
import { SESSION_COOKIE_NAME } from "../src/infrastructure/http/cookies.js";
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

describe("POST /api/auctions/:id/bids (§5.1, §7, RNF-009)", () => {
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
    uploadDir = await mkdtemp(path.join(tmpdir(), "pujalive-bids-"));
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

    app = await buildApp({
      env,
      checkDb: conn.checkHealth,
      auth,
      auctions: {
        service: auctionService,
        bids: bidService,
        photoStorage: stubPhotoStorage,
      },
    });
  }, 90_000);

  afterAll(async () => {
    await app.close();
    await conn.close();
    await rm(uploadDir, { recursive: true, force: true });
    await container.stop();
  });

  async function registerUser(): Promise<string> {
    seq += 1;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        name: `Bidder ${seq}`,
        email: `bidder-${seq}@example.com`,
        password: "password123",
      },
    });
    expect(res.statusCode).toBe(201);
    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE_NAME);
    if (!cookie) throw new Error("no session cookie");
    return `${SESSION_COOKIE_NAME}=${cookie.value}`;
  }

  async function makeLiveAuction(sellerId: string): Promise<string> {
    const now = Date.now();
    const [row] = await conn.db
      .insert(auctions)
      .values({
        sellerId,
        title: "Live auction for bids",
        description: "x",
        category: "other",
        photoUrl: "/uploads/x.webp",
        startingPrice: 50_000,
        minIncrement: 5_000,
        startsAt: new Date(now - 60_000),
        durationSeconds: 600,
        closesAt: new Date(now + 10 * 60_000),
        status: "live",
      })
      .returning({ id: auctions.id });
    if (!row) throw new Error("auction insert failed");
    return row.id;
  }

  async function userIdFromCookie(cookie: string): Promise<string> {
    const token = cookie.split("=")[1] ?? "";
    const res = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ user: { id: string } }>();
    expect(token.length).toBeGreaterThan(0);
    return body.user.id;
  }

  function postBid(cookie: string | null, auctionId: string, amount: unknown) {
    return app.inject({
      method: "POST",
      url: `/api/auctions/${auctionId}/bids`,
      headers: cookie ? { cookie } : {},
      payload: { amount },
    });
  }

  it("requires a session (401)", async () => {
    const res = await postBid(null, crypto.randomUUID(), 50_000);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: "UNAUTHORIZED" } });
  });

  it("accepts a valid bid and returns 201 with the bid summary", async () => {
    const sellerCookie = await registerUser();
    const bidderCookie = await registerUser();
    const sellerId = await userIdFromCookie(sellerCookie);
    const auctionId = await makeLiveAuction(sellerId);

    const res = await postBid(bidderCookie, auctionId, 50_000);

    expect(res.statusCode).toBe(201);
    const body = res.json<{
      bidId: string;
      auctionId: string;
      bidderId: string;
      amount: number;
      seq: number;
      currentPrice: number;
      closesAt: string;
    }>();
    expect(body.auctionId).toBe(auctionId);
    expect(body.amount).toBe(50_000);
    expect(body.seq).toBe(1);
    expect(body.currentPrice).toBe(50_000);
    expect(body.bidId).toBeTruthy();
  });

  it("rejects a low bid with the BID_TOO_LOW code", async () => {
    const sellerCookie = await registerUser();
    const bidderCookie = await registerUser();
    const auctionId = await makeLiveAuction(await userIdFromCookie(sellerCookie));

    const res = await postBid(bidderCookie, auctionId, 10_000);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "BID_TOO_LOW" } });
  });

  it("rejects the seller bidding on their own auction with BID_SELF", async () => {
    const sellerCookie = await registerUser();
    const auctionId = await makeLiveAuction(await userIdFromCookie(sellerCookie));

    const res = await postBid(sellerCookie, auctionId, 50_000);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "BID_SELF" } });
  });

  it("returns NOT_FOUND for an unknown auction", async () => {
    const cookie = await registerUser();
    const res = await postBid(cookie, crypto.randomUUID(), 50_000);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("rejects a non-integer amount with VALIDATION_ERROR", async () => {
    const cookie = await registerUser();
    const res = await postBid(cookie, crypto.randomUUID(), 50_000.5);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
  });

  it("rate-limits bids per user: 21st request in 10 s gets RATE_LIMIT_EXCEEDED", async () => {
    const cookie = await registerUser();
    const auctionId = crypto.randomUUID();

    let lastStatus = 0;
    for (let i = 0; i < 21; i++) {
      const res = await postBid(cookie, auctionId, 1);
      lastStatus = res.statusCode;
      if (i === 20) {
        expect(res.statusCode).toBe(429);
        expect(res.json()).toMatchObject({ error: { code: "RATE_LIMIT_EXCEEDED" } });
      } else {
        // NOT_FOUND (unknown auction) or BID_INVALID_AMOUNT — either way not 429.
        expect([404, 409]).toContain(res.statusCode);
      }
    }
    expect(lastStatus).toBe(429);
  });
});
