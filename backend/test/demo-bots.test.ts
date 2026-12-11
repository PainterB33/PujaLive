import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { AuctionService } from "../src/application/auctions.js";
import { AuthService } from "../src/application/auth.js";
import { BidService } from "../src/application/bids.js";
import { DemoBotService } from "../src/application/demo-bots.js";
import { parseEnv, type EnvConfig } from "../src/config/env.js";
import type { PhotoStorage } from "../src/application/ports.js";
import { SystemClock } from "../src/infrastructure/clock/system-clock.js";
import { createAuctionRepository } from "../src/infrastructure/db/auction-repository.js";
import { createBidRepository } from "../src/infrastructure/db/bid-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createSessionRepository } from "../src/infrastructure/db/session-repository.js";
import { createUserRepository } from "../src/infrastructure/db/user-repository.js";
import { auctions, bids, users } from "../src/infrastructure/db/schema.js";
import { buildApp } from "../src/infrastructure/http/app.js";
import { SESSION_COOKIE_NAME } from "../src/infrastructure/http/cookies.js";
import { CollectingEventPublisher } from "../src/infrastructure/sse/collecting-event-publisher.js";
import { CryptoRandomSource } from "../src/infrastructure/security/crypto-random.js";
import { Argon2PasswordHasher } from "../src/infrastructure/security/password-hasher.js";
import { CryptoSessionTokens } from "../src/infrastructure/security/session-tokens.js";
import { eq, like } from "drizzle-orm";

const BASE_ENV = {
  NODE_ENV: "test",
  APP_BASE_URL: "http://localhost:3000",
  PAYMENT_PROVIDER: "fake",
  EMAIL_PROVIDER: "console",
  PHOTO_STORAGE: "local",
  DEMO_MODE_ENABLED: "true",
};

const stubPhotoStorage: PhotoStorage = {
  store: () => Promise.resolve("/uploads/stub.webp"),
  ownsUrl: () => true,
};

const BOT_TICK_MS = 50;

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("waitFor timed out");
}

describe("demo bidders (RF-014, §6, §7)", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let env: EnvConfig;
  let app: FastifyInstance;
  let uploadDir: string;
  let demoBots: DemoBotService;
  let seq = 0;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    const uri = container.getConnectionUri();
    await runMigrations(uri);
    uploadDir = await mkdtemp(path.join(tmpdir(), "pujalive-bots-"));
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
      demoModeEnabled: true,
    });
    const auctionRepo = createAuctionRepository(conn.db);
    const auctionService = new AuctionService({ auctions: auctionRepo, clock });
    const bidService = new BidService({
      bids: createBidRepository(conn.db),
      clock,
      events: new CollectingEventPublisher(),
      paymentProvider: "fake",
    });
    demoBots = new DemoBotService({
      users: createUserRepository(conn.db),
      auctions: auctionRepo,
      bids: bidService,
      clock,
      random: new CryptoRandomSource(),
      tickMs: BOT_TICK_MS,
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
      demoBots,
    });
  }, 90_000);

  afterAll(async () => {
    demoBots.stopAll();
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
        name: `User ${seq}`,
        email: `user-${seq}@example.com`,
        password: "password123",
      },
    });
    expect(res.statusCode).toBe(201);
    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE_NAME);
    if (!cookie) throw new Error("no session cookie");
    return `${SESSION_COOKIE_NAME}=${cookie.value}`;
  }

  async function userId(cookie: string): Promise<string> {
    const res = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
    return res.json<{ user: { id: string } }>().user.id;
  }

  async function makeAuction(
    sellerId: string,
    opts: { isDemo: boolean; closesInMs?: number },
  ): Promise<string> {
    const now = Date.now();
    const [row] = await conn.db
      .insert(auctions)
      .values({
        sellerId,
        title: opts.isDemo ? "Demo auction" : "Regular auction",
        description: "x",
        category: "other",
        photoUrl: "/uploads/x.webp",
        startingPrice: 50_000,
        minIncrement: 5_000,
        startsAt: new Date(now - 60_000),
        durationSeconds: 600,
        closesAt: new Date(now + (opts.closesInMs ?? 10 * 60_000)),
        status: "live",
        isDemo: opts.isDemo,
      })
      .returning({ id: auctions.id });
    if (!row) throw new Error("auction insert failed");
    return row.id;
  }

  function activateBots(cookie: string | null, auctionId: string) {
    return app.inject({
      method: "POST",
      url: `/api/demo/auctions/${auctionId}/bots`,
      headers: cookie ? { cookie } : {},
    });
  }

  it("requires a session (401)", async () => {
    const res = await activateBots(null, crypto.randomUUID());
    expect(res.statusCode).toBe(401);
  });

  it("rejects non-demo auctions (403 AUCTION_NOT_DEMO)", async () => {
    const cookie = await registerUser();
    const auctionId = await makeAuction(await userId(cookie), { isDemo: false });
    const res = await activateBots(cookie, auctionId);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: { code: "AUCTION_NOT_DEMO" } });
  });

  it("bots bid the minimum on a live demo auction, round-robin across 3 accounts", async () => {
    const cookie = await registerUser();
    const auctionId = await makeAuction(await userId(cookie), { isDemo: true });

    const res = await activateBots(cookie, auctionId);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ bots: 3 });

    // Idempotent: a second activation must not spawn duplicate runners.
    const again = await activateBots(cookie, auctionId);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual({ bots: 3 });

    await waitFor(async () => {
      const rows = await conn.db
        .select({ bidCount: auctions.bidCount })
        .from(auctions)
        .where(eq(auctions.id, auctionId));
      return (rows[0]?.bidCount ?? 0) >= 4;
    });

    const placed = await conn.db
      .select({ bidderId: bids.bidderId, amount: bids.amount })
      .from(bids)
      .where(eq(bids.auctionId, auctionId));

    // Minimum-allowed bids only: 50 000, then +5 000 each accepted bid.
    const amounts = placed.map((b) => b.amount).sort((a, b) => a - b);
    expect(amounts[0]).toBe(50_000);
    for (let i = 1; i < amounts.length; i++) {
      expect(amounts[i]).toBe(amounts[i - 1]! + 5_000);
    }

    // At most the three fixed bot accounts ever bid.
    const botRows = await conn.db
      .select({ id: users.id })
      .from(users)
      .where(like(users.email, "bot-%@pujalive.local"));
    expect(botRows.length).toBe(3);
    const bidderIds = new Set(placed.map((b) => b.bidderId));
    for (const id of bidderIds) {
      expect(botRows.map((b) => b.id)).toContain(id);
    }
  });

  it("stops bidding at the price cap (3× starting price)", async () => {
    const cookie = await registerUser();
    const auctionId = await makeAuction(await userId(cookie), { isDemo: true });

    const res = await activateBots(cookie, auctionId);
    expect(res.statusCode).toBe(201);

    // Cap = 50 000 × 3 = 150 000; bots stop once the next minimum exceeds it.
    await waitFor(async () => {
      const rows = await conn.db
        .select({ currentPrice: auctions.currentPrice })
        .from(auctions)
        .where(eq(auctions.id, auctionId));
      return (rows[0]?.currentPrice ?? 0) >= 150_000;
    });

    const before = await conn.db
      .select({ bidCount: auctions.bidCount })
      .from(auctions)
      .where(eq(auctions.id, auctionId));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const after = await conn.db
      .select({ bidCount: auctions.bidCount })
      .from(auctions)
      .where(eq(auctions.id, auctionId));
    expect(after[0]?.bidCount).toBe(before[0]?.bidCount);
    // 50k..150k step 5k = 21 bids, never above the cap.
    expect(before[0]?.bidCount).toBe(21);
  });

  it("returns 404 for an unknown auction", async () => {
    const cookie = await registerUser();
    const res = await activateBots(cookie, crypto.randomUUID());
    expect(res.statusCode).toBe(404);
  });
});
