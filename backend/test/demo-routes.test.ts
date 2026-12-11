import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { AuctionService } from "../src/application/auctions.js";
import { AuthService } from "../src/application/auth.js";
import { BidService } from "../src/application/bids.js";
import type { PhotoStorage, ProcessedPhoto } from "../src/application/ports.js";
import { parseEnv, type EnvConfig } from "../src/config/env.js";
import { SystemClock } from "../src/infrastructure/clock/system-clock.js";
import { createAuctionRepository } from "../src/infrastructure/db/auction-repository.js";
import { createBidRepository } from "../src/infrastructure/db/bid-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createSessionRepository } from "../src/infrastructure/db/session-repository.js";
import { createUserRepository } from "../src/infrastructure/db/user-repository.js";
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
  LOCAL_UPLOAD_DIR: "./uploads",
};

describe("Demo auctions (RF-009)", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let app: FastifyInstance;
  let disabledApp: FastifyInstance;
  const storedPhotos: ProcessedPhoto[] = [];

  const photoStorage: PhotoStorage = {
    store: (photo) => {
      storedPhotos.push(photo);
      return Promise.resolve("/uploads/demo-auction.webp");
    },
    ownsUrl: (url) => url === "/uploads/demo-auction.webp",
  };

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    const uri = container.getConnectionUri();
    await runMigrations(uri);
    conn = createDb(uri);

    const buildServices = (env: EnvConfig) => {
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
      const auctions = new AuctionService({
        auctions: createAuctionRepository(conn.db),
        clock,
      });
      const bids = new BidService({
        bids: createBidRepository(conn.db),
        clock,
        events: new CollectingEventPublisher(),
        paymentProvider: "fake",
      });
      return { auth, auctions, bids };
    };

    const enabledEnv = parseEnv({ ...BASE_ENV, DATABASE_URL: uri, DEMO_MODE_ENABLED: "true" });
    const enabled = buildServices(enabledEnv);
    app = await buildApp({
      env: enabledEnv,
      checkDb: conn.checkHealth,
      auth: enabled.auth,
      auctions: { service: enabled.auctions, bids: enabled.bids, photoStorage },
    });

    const disabledEnv = parseEnv({ ...BASE_ENV, DATABASE_URL: uri, DEMO_MODE_ENABLED: "false" });
    const disabled = buildServices(disabledEnv);
    disabledApp = await buildApp({
      env: disabledEnv,
      checkDb: conn.checkHealth,
      auth: disabled.auth,
      auctions: { service: disabled.auctions, bids: disabled.bids, photoStorage },
    });
  }, 90_000);

  afterAll(async () => {
    await app.close();
    await disabledApp.close();
    await conn.close();
    await container.stop();
  });

  async function registerCookie(target: FastifyInstance, email: string): Promise<string> {
    const res = await target.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name: "Demo Seller", email, password: "password123" },
    });
    expect(res.statusCode).toBe(201);
    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE_NAME);
    if (!cookie) throw new Error("no session cookie");
    return `${SESSION_COOKIE_NAME}=${cookie.value}`;
  }

  it("rejects demo auction creation when DEMO_MODE_ENABLED=false", async () => {
    const res = await disabledApp.inject({ method: "POST", url: "/api/demo/auctions" });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: { code: string } }>().error.code).toBe("DEMO_MODE_DISABLED");
    expect(storedPhotos).toHaveLength(0);
  });

  it("requires a session when demo mode is enabled", async () => {
    const res = await app.inject({ method: "POST", url: "/api/demo/auctions" });
    expect(res.statusCode).toBe(401);
    expect(res.json<{ error: { code: string } }>().error.code).toBe("UNAUTHORIZED");
  });

  it("creates a live 2-minute demo auction for the session user", async () => {
    const cookie = await registerCookie(app, "demo-seller@example.com");
    const before = Date.now();
    const res = await app.inject({
      method: "POST",
      url: "/api/demo/auctions",
      headers: { cookie },
    });
    const after = Date.now();

    expect(res.statusCode).toBe(201);
    const body = res.json<{
      id: string;
      title: string;
      status: string;
      isDemo: boolean;
      durationSeconds: number;
      startingPrice: number;
      minIncrement: number;
      currentPrice: number | null;
      bidCount: number;
      sellerAlias: string;
      photoUrl: string;
      startsAt: string;
      closesAt: string;
    }>();

    expect(body.isDemo).toBe(true);
    expect(body.status).toBe("live");
    expect(body.durationSeconds).toBe(120);
    expect(body.startingPrice).toBe(50_000);
    expect(body.minIncrement).toBe(5_000);
    expect(body.currentPrice).toBeNull();
    expect(body.bidCount).toBe(0);
    expect(body.sellerAlias).toMatch(/^demo-seller-\d{4}$/);
    expect(body.photoUrl).toBe("/uploads/demo-auction.webp");
    expect(JSON.stringify(body)).not.toContain("demo-seller@example.com");

    const startsAt = Date.parse(body.startsAt);
    const closesAt = Date.parse(body.closesAt);
    expect(closesAt - startsAt).toBe(120_000);
    expect(startsAt).toBeGreaterThanOrEqual(before - 5_000);
    expect(startsAt).toBeLessThanOrEqual(after + 5_000);

    expect(storedPhotos).toHaveLength(1);
    expect(storedPhotos[0]?.contentType).toBe("image/webp");
    expect(storedPhotos[0]?.data.byteLength).toBeGreaterThan(0);
  });
});
