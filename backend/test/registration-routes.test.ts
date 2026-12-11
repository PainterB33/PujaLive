import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { AuctionService } from "../src/application/auctions.js";
import { AuthService } from "../src/application/auth.js";
import { BidService } from "../src/application/bids.js";
import { RegistrationService } from "../src/application/registrations.js";
import { parseEnv, type EnvConfig } from "../src/config/env.js";
import type { PhotoStorage } from "../src/application/ports.js";
import { SystemClock } from "../src/infrastructure/clock/system-clock.js";
import { createAuctionRepository } from "../src/infrastructure/db/auction-repository.js";
import { createBidRepository } from "../src/infrastructure/db/bid-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createRegistrationRepository } from "../src/infrastructure/db/registration-repository.js";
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

describe("auction registrations (RF-011, §6, §7)", () => {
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
    uploadDir = await mkdtemp(path.join(tmpdir(), "pujalive-reg-"));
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
    const auctionRepo = createAuctionRepository(conn.db);
    const auctionService = new AuctionService({ auctions: auctionRepo, clock });
    const bidService = new BidService({
      bids: createBidRepository(conn.db),
      clock,
      events: new CollectingEventPublisher(),
      paymentProvider: "fake",
    });
    const registrations = new RegistrationService({
      registrations: createRegistrationRepository(conn.db),
      auctions: auctionRepo,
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
      registrations,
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

  async function makeAuction(
    sellerId: string,
    timing: { startsAt: Date; closesAt: Date; status: string },
  ): Promise<string> {
    const [row] = await conn.db
      .insert(auctions)
      .values({
        sellerId,
        title: "Auction for registrations",
        description: "x",
        category: "other",
        photoUrl: "/uploads/x.webp",
        startingPrice: 50_000,
        minIncrement: 5_000,
        startsAt: timing.startsAt,
        durationSeconds: 600,
        closesAt: timing.closesAt,
        status: timing.status,
      })
      .returning({ id: auctions.id });
    if (!row) throw new Error("auction insert failed");
    return row.id;
  }

  function scheduledAuction(sellerId: string): Promise<string> {
    const now = Date.now();
    return makeAuction(sellerId, {
      startsAt: new Date(now + 30 * 60_000),
      closesAt: new Date(now + 40 * 60_000),
      status: "scheduled",
    });
  }

  function postRegistration(cookie: string | null, auctionId: string) {
    return app.inject({
      method: "POST",
      url: `/api/auctions/${auctionId}/registration`,
      headers: cookie ? { cookie } : {},
    });
  }

  function deleteRegistration(cookie: string, auctionId: string) {
    return app.inject({
      method: "DELETE",
      url: `/api/auctions/${auctionId}/registration`,
      headers: { cookie },
    });
  }

  function listMine(cookie: string | null) {
    return app.inject({
      method: "GET",
      url: "/api/me/registrations",
      headers: cookie ? { cookie } : {},
    });
  }

  function upcoming(cookie: string | null, withinMinutes = 10) {
    return app.inject({
      method: "GET",
      url: `/api/me/registrations/upcoming?withinMinutes=${withinMinutes}`,
      headers: cookie ? { cookie } : {},
    });
  }

  it("requires a session (401)", async () => {
    const res = await postRegistration(null, crypto.randomUUID());
    expect(res.statusCode).toBe(401);
  });

  it("registers a scheduled auction idempotently and lists it once", async () => {
    const sellerCookie = await registerUser();
    const bidderCookie = await registerUser();
    const sellerRes = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: sellerCookie },
    });
    const sellerId = sellerRes.json<{ user: { id: string } }>().user.id;
    const auctionId = await scheduledAuction(sellerId);

    const first = await postRegistration(bidderCookie, auctionId);
    expect(first.statusCode).toBe(201);
    expect(first.json<{ id: string }>().id).toBe(auctionId);

    // RF-011: registering again must not duplicate the "mis subastas" entry.
    const second = await postRegistration(bidderCookie, auctionId);
    expect(second.statusCode).toBe(201);

    const list = await listMine(bidderCookie);
    expect(list.statusCode).toBe(200);
    const body = list.json<{ items: { id: string }[]; total: number }>();
    expect(body.total).toBe(1);
    expect(body.items.map((i) => i.id)).toEqual([auctionId]);
  });

  it("rejects registration for a non-scheduled auction", async () => {
    const sellerCookie = await registerUser();
    const bidderCookie = await registerUser();
    const sellerRes = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: sellerCookie },
    });
    const sellerId = sellerRes.json<{ user: { id: string } }>().user.id;
    const now = Date.now();
    const liveId = await makeAuction(sellerId, {
      startsAt: new Date(now - 60_000),
      closesAt: new Date(now + 10 * 60_000),
      status: "live",
    });

    const res = await postRegistration(bidderCookie, liveId);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: "AUCTION_NOT_SCHEDULED" } });
  });

  it("returns 404 for an unknown auction", async () => {
    const bidderCookie = await registerUser();
    const res = await postRegistration(bidderCookie, crypto.randomUUID());
    expect(res.statusCode).toBe(404);
  });

  it("unregisters and then lists nothing", async () => {
    const sellerCookie = await registerUser();
    const bidderCookie = await registerUser();
    const sellerRes = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: sellerCookie },
    });
    const sellerId = sellerRes.json<{ user: { id: string } }>().user.id;
    const auctionId = await scheduledAuction(sellerId);

    await postRegistration(bidderCookie, auctionId);
    const del = await deleteRegistration(bidderCookie, auctionId);
    expect(del.statusCode).toBe(204);

    // Second delete has nothing to remove.
    const again = await deleteRegistration(bidderCookie, auctionId);
    expect(again.statusCode).toBe(404);

    const list = await listMine(bidderCookie);
    expect(list.json<{ total: number }>().total).toBe(0);
  });

  it("does not leak other users' registrations", async () => {
    const sellerCookie = await registerUser();
    const bidderCookie = await registerUser();
    const otherCookie = await registerUser();
    const sellerRes = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: sellerCookie },
    });
    const sellerId = sellerRes.json<{ user: { id: string } }>().user.id;
    const auctionId = await scheduledAuction(sellerId);

    await postRegistration(bidderCookie, auctionId);
    const list = await listMine(otherCookie);
    expect(list.json<{ total: number }>().total).toBe(0);
  });

  it("GET /me/registrations/upcoming requires a session (401)", async () => {
    const res = await upcoming(null);
    expect(res.statusCode).toBe(401);
  });

  it("upcoming returns only registered lots starting within the window", async () => {
    const sellerCookie = await registerUser();
    const bidderCookie = await registerUser();
    const sellerRes = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: sellerCookie },
    });
    const sellerId = sellerRes.json<{ user: { id: string } }>().user.id;
    const now = Date.now();

    const soonId = await makeAuction(sellerId, {
      startsAt: new Date(now + 5 * 60_000),
      closesAt: new Date(now + 15 * 60_000),
      status: "scheduled",
    });
    const laterId = await makeAuction(sellerId, {
      startsAt: new Date(now + 2 * 60 * 60_000),
      closesAt: new Date(now + 3 * 60 * 60_000),
      status: "scheduled",
    });
    const unregisteredId = await makeAuction(sellerId, {
      startsAt: new Date(now + 5 * 60_000),
      closesAt: new Date(now + 15 * 60_000),
      status: "scheduled",
    });

    await postRegistration(bidderCookie, soonId);
    await postRegistration(bidderCookie, laterId);

    const res = await upcoming(bidderCookie);
    expect(res.statusCode).toBe(200);
    const body = res.json<{ items: { id: string; startsAt: string }[] }>();
    expect(body.items.map((i) => i.id)).toEqual([soonId]);
    expect(body.items[0]?.startsAt).toBeTruthy();
    expect(body.items.map((i) => i.id)).not.toContain(unregisteredId);
    expect(body.items.map((i) => i.id)).not.toContain(laterId);
  });

  it("upcoming widens with withinMinutes", async () => {
    const sellerCookie = await registerUser();
    const bidderCookie = await registerUser();
    const sellerRes = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: sellerCookie },
    });
    const sellerId = sellerRes.json<{ user: { id: string } }>().user.id;
    const now = Date.now();
    const laterId = await makeAuction(sellerId, {
      startsAt: new Date(now + 30 * 60_000),
      closesAt: new Date(now + 40 * 60_000),
      status: "scheduled",
    });
    await postRegistration(bidderCookie, laterId);

    expect((await upcoming(bidderCookie)).json<{ items: unknown[] }>().items).toHaveLength(0);
    const wide = await upcoming(bidderCookie, 60);
    expect(wide.json<{ items: { id: string }[] }>().items.map((i) => i.id)).toEqual([laterId]);
  });
});
