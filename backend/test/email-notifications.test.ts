import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { AuctionNoticeService } from "../src/application/auction-notices.js";
import { AuthService } from "../src/application/auth.js";
import { EmailVerificationService } from "../src/application/verification.js";
import { parseEnv, type EnvConfig } from "../src/config/env.js";
import type { EmailMessage, EmailSender } from "../src/application/ports.js";
import { FakeClock } from "../src/infrastructure/clock/fake-clock.js";
import { SystemClock } from "../src/infrastructure/clock/system-clock.js";
import { createAuctionNoticeRepository } from "../src/infrastructure/db/auction-notice-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { createEmailVerificationRepository } from "../src/infrastructure/db/email-verification-repository.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createSessionRepository } from "../src/infrastructure/db/session-repository.js";
import { createUserRepository } from "../src/infrastructure/db/user-repository.js";
import { auctions, registrations, users } from "../src/infrastructure/db/schema.js";
import { buildApp } from "../src/infrastructure/http/app.js";
import { SESSION_COOKIE_NAME } from "../src/infrastructure/http/cookies.js";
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

/** Collects messages; can be told to fail the next send. */
class CollectingEmailSender implements EmailSender {
  readonly sent: EmailMessage[] = [];
  failNext = false;

  send(message: EmailMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error("provider down"));
    }
    this.sent.push(message);
    return Promise.resolve();
  }
}

describe("email verification and auction notices (RF-013, RN-11)", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let env: EnvConfig;
  let app: FastifyInstance;
  let uploadDir: string;
  let sender: CollectingEmailSender;
  let verification: EmailVerificationService;
  let noticeClock: FakeClock;
  let notices: AuctionNoticeService;
  let seq = 0;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    const uri = container.getConnectionUri();
    await runMigrations(uri);
    uploadDir = await mkdtemp(path.join(tmpdir(), "pujalive-mail-"));
    conn = createDb(uri);
    env = parseEnv({ ...BASE_ENV, DATABASE_URL: uri, LOCAL_UPLOAD_DIR: uploadDir });
    const clock = new SystemClock();
    sender = new CollectingEmailSender();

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
    verification = new EmailVerificationService({
      verifications: createEmailVerificationRepository(conn.db),
      users: createUserRepository(conn.db),
      tokens: new CryptoSessionTokens(),
      email: sender,
      clock,
      appBaseUrl: env.APP_BASE_URL,
    });

    app = await buildApp({ env, checkDb: conn.checkHealth, auth, verification });

    noticeClock = new FakeClock(Date.now());
    notices = new AuctionNoticeService({
      notices: createAuctionNoticeRepository(conn.db),
      email: sender,
      clock: noticeClock,
      appBaseUrl: env.APP_BASE_URL,
      retryCooldownMs: 1_000,
    });
  }, 90_000);

  afterAll(async () => {
    await app.close();
    await conn.close();
    await rm(uploadDir, { recursive: true, force: true });
    await container.stop();
  });

  async function registerViaHttp(): Promise<{ email: string }> {
    seq += 1;
    const email = `user-${seq}@example.com`;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name: `User ${seq}`, email, password: "password123" },
    });
    expect(res.statusCode).toBe(201);
    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE_NAME);
    expect(cookie).toBeTruthy();
    return { email };
  }

  async function makeUser(opts: {
    verified: boolean;
    demo?: boolean;
  }): Promise<{ id: string; email: string }> {
    seq += 1;
    const email = `notice-${seq}@example.com`;
    const [row] = await conn.db
      .insert(users)
      .values({
        name: `Notice ${seq}`,
        alias: `notice-${seq}`,
        email,
        passwordHash: "hash",
        isDemo: opts.demo ?? false,
        emailVerifiedAt: opts.verified ? new Date() : null,
      })
      .returning({ id: users.id });
    if (!row) throw new Error("user insert failed");
    return { id: row.id, email };
  }

  async function makeScheduledAuction(sellerId: string, startsAt: Date): Promise<string> {
    const [row] = await conn.db
      .insert(auctions)
      .values({
        sellerId,
        title: `Notice lot ${seq}`,
        description: "x",
        category: "other",
        photoUrl: "/uploads/x.webp",
        startingPrice: 50_000,
        minIncrement: 5_000,
        startsAt,
        durationSeconds: 600,
        closesAt: new Date(startsAt.getTime() + 600_000),
        status: "scheduled",
      })
      .returning({ id: auctions.id });
    if (!row) throw new Error("auction insert failed");
    return row.id;
  }

  async function registerFor(userId: string, auctionId: string): Promise<void> {
    await conn.db.insert(registrations).values({ userId, auctionId });
  }

  async function emailSentAt(userId: string, auctionId: string): Promise<Date | null> {
    const rows = await conn.db
      .select({ emailSentAt: registrations.emailSentAt })
      .from(registrations)
      .where(and(eq(registrations.userId, userId), eq(registrations.auctionId, auctionId)));
    return rows[0]?.emailSentAt ?? null;
  }

  it("register sends a verification email whose link verifies the account", async () => {
    const before = sender.sent.length;
    const { email } = await registerViaHttp();

    const message = sender.sent[before];
    expect(message?.to).toBe(email);
    const match = /\/verify-email\?token=([^\s]+)/.exec(message?.text ?? "");
    expect(match?.[1]).toBeTruthy();
    const token = decodeURIComponent(match![1]!);

    const res = await app.inject({
      method: "POST",
      url: "/api/auth/verify-email",
      payload: { token },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ verified: true });

    const rows = await conn.db.select().from(users).where(eq(users.email, email));
    expect(rows[0]?.emailVerifiedAt).not.toBeNull();

    // Single use: the same token cannot verify twice.
    const again = await app.inject({
      method: "POST",
      url: "/api/auth/verify-email",
      payload: { token },
    });
    expect(again.statusCode).toBe(400);
    expect(again.json()).toEqual({ error: { code: "EMAIL_TOKEN_INVALID" } });
  });

  it("rejects an unknown or malformed token", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/verify-email",
      payload: { token: "not-a-real-token" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: "EMAIL_TOKEN_INVALID" } });
  });

  it("sends exactly one start notice to a verified registrant", async () => {
    const seller = await makeUser({ verified: true });
    const bidder = await makeUser({ verified: true });
    const startsAt = new Date(noticeClock.now().getTime() + 5 * 60_000);
    const auctionId = await makeScheduledAuction(seller.id, startsAt);
    await registerFor(bidder.id, auctionId);

    const before = sender.sent.length;
    const first = await notices.runOnce();
    expect(first.sent).toBe(1);

    const message = sender.sent[before];
    expect(message?.to).toBe(bidder.email);
    expect(message?.text).toContain(`/auctions/${auctionId}`);
    expect(await emailSentAt(bidder.id, auctionId)).not.toBeNull();

    // Second pass: email_sent_at is set, so nothing is sent again (RF-013).
    const second = await notices.runOnce();
    expect(second.sent).toBe(0);
    expect(sender.sent.length).toBe(before + 1);
  });

  it("never emails unverified or demo registrants (RN-11)", async () => {
    const seller = await makeUser({ verified: true });
    const unverified = await makeUser({ verified: false });
    const demo = await makeUser({ verified: true, demo: true });
    const startsAt = new Date(noticeClock.now().getTime() + 5 * 60_000);
    const auctionId = await makeScheduledAuction(seller.id, startsAt);
    await registerFor(unverified.id, auctionId);
    await registerFor(demo.id, auctionId);

    const before = sender.sent.length;
    const report = await notices.runOnce();
    expect(report.sent).toBe(0);
    expect(sender.sent.length).toBe(before);
    expect(await emailSentAt(unverified.id, auctionId)).toBeNull();
  });

  it("keeps email_sent_at null on provider failure and retries after cooldown", async () => {
    const seller = await makeUser({ verified: true });
    const bidder = await makeUser({ verified: true });
    const startsAt = new Date(noticeClock.now().getTime() + 5 * 60_000);
    const auctionId = await makeScheduledAuction(seller.id, startsAt);
    await registerFor(bidder.id, auctionId);

    sender.failNext = true;
    const failed = await notices.runOnce();
    expect(failed.failed).toBe(1);
    expect(await emailSentAt(bidder.id, auctionId)).toBeNull();

    // Inside the cooldown window the same registration is skipped.
    const cooled = await notices.runOnce();
    expect(cooled.skipped).toBe(1);

    noticeClock.advance(2_000);
    const retried = await notices.runOnce();
    expect(retried.sent).toBe(1);
    expect(await emailSentAt(bidder.id, auctionId)).not.toBeNull();
  });
});
