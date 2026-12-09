import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import sharp from "sharp";
import { AuctionService } from "../src/application/auctions.js";
import { AuthService } from "../src/application/auth.js";
import { BidService } from "../src/application/bids.js";
import { parseEnv, type EnvConfig } from "../src/config/env.js";
import { SystemClock } from "../src/infrastructure/clock/system-clock.js";
import { createAuctionRepository } from "../src/infrastructure/db/auction-repository.js";
import { createBidRepository } from "../src/infrastructure/db/bid-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createSessionRepository } from "../src/infrastructure/db/session-repository.js";
import { createUserRepository } from "../src/infrastructure/db/user-repository.js";
import { auctions } from "../src/infrastructure/db/schema.js";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/infrastructure/http/app.js";
import { SESSION_COOKIE_NAME } from "../src/infrastructure/http/cookies.js";
import { LocalPhotoStorage } from "../src/infrastructure/photos/local-photo-storage.js";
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

const BOUNDARY = "----pujaliveTestBoundary7f3a";

function multipartPayload(
  fields: Record<string, string>,
  file?: { filename: string; contentType: string; data: Uint8Array },
): { payload: Buffer; contentType: string } {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="photo"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      ),
      Buffer.from(file.data),
      Buffer.from("\r\n"),
    );
  }
  parts.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${BOUNDARY}`,
  };
}

async function pngImage(width = 64, height = 48): Promise<Uint8Array> {
  const buf = await sharp({
    create: { width, height, channels: 3, background: { r: 30, g: 120, b: 200 } },
  })
    .png()
    .toBuffer();
  return new Uint8Array(buf);
}

function validFields(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    title: "Test auction",
    description: "A nice item",
    category: "electronics",
    starting_price: "50000",
    min_increment: "5000",
    starts_at: new Date(Date.now() + 3600_000).toISOString(),
    duration_seconds: "3600",
    ...overrides,
  };
}

describe("Auctions (RF-002..RF-004, RN-08)", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let env: EnvConfig;
  let app: FastifyInstance;
  let uploadDir: string;
  let clock: SystemClock;

  async function registerUser(email: string, name = "Seller One"): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name, email, password: "password123" },
    });
    expect(res.statusCode).toBe(201);
    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE_NAME);
    if (!cookie) throw new Error("no session cookie");
    return `${SESSION_COOKIE_NAME}=${cookie.value}`;
  }

  async function createAuction(
    cookie: string,
    fields: Record<string, string> = validFields(),
    file?: { filename: string; contentType: string; data: Uint8Array },
  ) {
    const { payload, contentType } = multipartPayload(
      fields,
      file ?? { filename: "photo.png", contentType: "image/png", data: await pngImage() },
    );
    return app.inject({
      method: "POST",
      url: "/api/auctions",
      headers: { cookie, "content-type": contentType },
      payload,
    });
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    const uri = container.getConnectionUri();
    await runMigrations(uri);
    uploadDir = await mkdtemp(path.join(tmpdir(), "pujalive-uploads-"));
    conn = createDb(uri);
    env = parseEnv({
      ...BASE_ENV,
      DATABASE_URL: uri,
      LOCAL_UPLOAD_DIR: uploadDir,
    });
    clock = new SystemClock();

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

    app = await buildApp({
      env,
      checkDb: conn.checkHealth,
      auth,
      auctions: {
        service: auctions,
        bids,
        photoStorage: new LocalPhotoStorage(uploadDir),
      },
    });
  }, 90_000);

  afterAll(async () => {
    await app.close();
    await conn.close();
    await rm(uploadDir, { recursive: true, force: true });
    await container.stop();
  });

  it("requires a session to create an auction", async () => {
    const { payload, contentType } = multipartPayload(validFields(), {
      filename: "p.png",
      contentType: "image/png",
      data: await pngImage(),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/auctions",
      headers: { "content-type": contentType },
      payload,
    });
    expect(res.statusCode).toBe(401);
  });

  it("creates a scheduled auction with a stored photo and alias only", async () => {
    const cookie = await registerUser("seller1@example.com", "Vendedor Uno");
    const res = await createAuction(cookie, validFields({ title: "Retro console" }));

    expect(res.statusCode).toBe(201);
    const body = res.json<Record<string, unknown>>();
    expect(body.status).toBe("scheduled");
    expect(body.title).toBe("Retro console");
    expect(body.photoUrl).toMatch(/^\/uploads\/[\w-]+\.webp$/);
    expect(body.sellerAlias).toMatch(/^vendedor-uno-\d{4}$/);
    expect(body.bidCount).toBe(0);
    expect(JSON.stringify(body)).not.toContain("seller1@example.com");
  });

  it("rejects creation without a photo", async () => {
    const cookie = await registerUser("seller2@example.com");
    const { payload, contentType } = multipartPayload(validFields());
    const res = await app.inject({
      method: "POST",
      url: "/api/auctions",
      headers: { cookie, "content-type": contentType },
      payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string; field?: string } }>().error).toMatchObject({
      code: "VALIDATION_ERROR",
      field: "photo",
    });
  });

  it("rejects a fake image type and an out-of-range price", async () => {
    const cookie = await registerUser("seller3@example.com");

    const fakeFile = await createAuction(cookie, validFields(), {
      filename: "evil.png",
      contentType: "image/png",
      data: new TextEncoder().encode("not really a png"),
    });
    expect(fakeFile.statusCode).toBe(400);
    expect(fakeFile.json<{ error: { field?: string } }>().error.field).toBe("photo");

    const badPrice = await createAuction(cookie, validFields({ starting_price: "100" }));
    expect(badPrice.statusCode).toBe(400);
    expect(badPrice.json<{ error: { field?: string } }>().error.field).toBe("starting_price");

    const pastStart = await createAuction(
      cookie,
      validFields({ starts_at: new Date(Date.now() - 60_000).toISOString() }),
    );
    expect(pastStart.statusCode).toBe(400);
    expect(pastStart.json<{ error: { field?: string } }>().error.field).toBe("starts_at");
  });

  it("gets an auction by id with serverNow and 404s unknown ids", async () => {
    const cookie = await registerUser("seller4@example.com");
    const created = await createAuction(cookie);
    const id = created.json<{ id: string }>().id;

    const res = await app.inject({ method: "GET", url: `/api/auctions/${id}` });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ serverNow: string; status: string }>();
    expect(body.status).toBe("scheduled");
    expect(Date.parse(body.serverNow)).not.toBeNaN();

    const missing = await app.inject({
      method: "GET",
      url: "/api/auctions/00000000-0000-0000-0000-000000000000",
    });
    expect(missing.statusCode).toBe(404);
  });

  it("lists auctions filtered by category, status and text with pagination", async () => {
    const cookie = await registerUser("seller5@example.com");
    await createAuction(cookie, validFields({ title: "Vintage lamp", category: "home" }));
    await createAuction(cookie, validFields({ title: "Gaming mouse", category: "electronics" }));

    const all = await app.inject({ method: "GET", url: "/api/auctions?pageSize=50" });
    expect(all.statusCode).toBe(200);
    const allBody = all.json<{ items: unknown[]; total: number }>();
    expect(allBody.total).toBeGreaterThanOrEqual(2);

    const home = await app.inject({
      method: "GET",
      url: "/api/auctions?category=home&status=scheduled",
    });
    const homeBody = home.json<{ items: { category: string; status: string }[] }>();
    expect(homeBody.items.length).toBeGreaterThanOrEqual(1);
    for (const item of homeBody.items) {
      expect(item.category).toBe("home");
      expect(item.status).toBe("scheduled");
    }

    const search = await app.inject({ method: "GET", url: "/api/auctions?q=vintage" });
    const searchBody = search.json<{ items: { title: string }[] }>();
    expect(searchBody.items.some((i) => i.title === "Vintage lamp")).toBe(true);
    expect(searchBody.items.some((i) => i.title === "Gaming mouse")).toBe(false);

    const paged = await app.inject({ method: "GET", url: "/api/auctions?page=1&pageSize=1" });
    const pagedBody = paged.json<{ items: unknown[]; total: number; pageSize: number }>();
    expect(pagedBody.items).toHaveLength(1);
    expect(pagedBody.total).toBe(allBody.total);
  });

  it("lets the owner edit a scheduled auction but not others' or live ones", async () => {
    const owner = await registerUser("owner@example.com", "Dueño");
    const other = await registerUser("other@example.com", "Ajeno");

    const created = await createAuction(owner, validFields({ title: "Editable item" }));
    const id = created.json<{ id: string }>().id;

    // Someone else's auction → 403
    const foreignBody = multipartPayload(validFields({ title: "Hijack" }));
    const foreign = await app.inject({
      method: "PUT",
      url: `/api/auctions/${id}`,
      headers: { cookie: other, "content-type": foreignBody.contentType },
      payload: foreignBody.payload,
    });
    expect(foreign.statusCode).toBe(403);

    // Owner edit → 200
    const { payload, contentType } = multipartPayload(validFields({ title: "Edited title" }));
    const edited = await app.inject({
      method: "PUT",
      url: `/api/auctions/${id}`,
      headers: { cookie: owner, "content-type": contentType },
      payload,
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json<{ title: string }>().title).toBe("Edited title");

    // Force the auction live in the DB (starts_at in the past) → edit rejected
    await conn.db
      .update(auctions)
      .set({
        startsAt: new Date(Date.now() - 60_000),
        closesAt: new Date(Date.now() + 3600_000),
      })
      .where(eq(auctions.id, id));

    const liveEdit = await app.inject({
      method: "PUT",
      url: `/api/auctions/${id}`,
      headers: { cookie: owner, "content-type": contentType },
      payload,
    });
    expect(liveEdit.statusCode).toBe(403);

    // And it now lists as live
    const detail = await app.inject({ method: "GET", url: `/api/auctions/${id}` });
    expect(detail.json<{ status: string }>().status).toBe("live");
  });

  it("lets the owner cancel a scheduled auction only", async () => {
    const owner = await registerUser("cancel-owner@example.com");
    const other = await registerUser("cancel-other@example.com");

    const created = await createAuction(owner);
    const id = created.json<{ id: string }>().id;

    const foreignCancel = await app.inject({
      method: "POST",
      url: `/api/auctions/${id}/cancel`,
      headers: { cookie: other },
    });
    expect(foreignCancel.statusCode).toBe(403);

    const cancelled = await app.inject({
      method: "POST",
      url: `/api/auctions/${id}/cancel`,
      headers: { cookie: owner },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json<{ status: string }>().status).toBe("cancelled");

    // Cancelling again → still forbidden (cancelled is terminal)
    const again = await app.inject({
      method: "POST",
      url: `/api/auctions/${id}/cancel`,
      headers: { cookie: owner },
    });
    expect(again.statusCode).toBe(403);
  });

  it("stores auction photos under /uploads and serves them", async () => {
    const cookie = await registerUser("photos@example.com");
    const res = await createAuction(cookie);
    const photoUrl = res.json<{ photoUrl: string }>().photoUrl;
    expect(photoUrl).toMatch(/^\/uploads\//);

    const served = await app.inject({ method: "GET", url: photoUrl });
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-type"]).toContain("image/webp");
  });

  it("rejects unauthenticated edit and cancel with 401", async () => {
    const cookie = await registerUser("authz-owner@example.com");
    const created = await createAuction(cookie);
    const id = created.json<{ id: string }>().id;

    const { payload, contentType } = multipartPayload(validFields());
    const edit = await app.inject({
      method: "PUT",
      url: `/api/auctions/${id}`,
      headers: { "content-type": contentType },
      payload,
    });
    expect(edit.statusCode).toBe(401);

    const cancel = await app.inject({
      method: "POST",
      url: `/api/auctions/${id}/cancel`,
    });
    expect(cancel.statusCode).toBe(401);
  });

  it("returns 404 when the owner edits or cancels an unknown auction", async () => {
    const cookie = await registerUser("authz-404@example.com");
    const unknown = "00000000-0000-0000-0000-000000000000";

    const { payload, contentType } = multipartPayload(validFields());
    const edit = await app.inject({
      method: "PUT",
      url: `/api/auctions/${unknown}`,
      headers: { cookie, "content-type": contentType },
      payload,
    });
    expect(edit.statusCode).toBe(404);

    const cancel = await app.inject({
      method: "POST",
      url: `/api/auctions/${unknown}/cancel`,
      headers: { cookie },
    });
    expect(cancel.statusCode).toBe(404);
  });

  it("rejects a foreign photo_url on edit but accepts the auction's own", async () => {
    const cookie = await registerUser("photo-url@example.com");
    const created = await createAuction(cookie);
    const { id, photoUrl } = created.json<{ id: string; photoUrl: string }>();

    const foreign = multipartPayload(validFields({ photo_url: "https://evil.example/x.webp" }));
    const foreignRes = await app.inject({
      method: "PUT",
      url: `/api/auctions/${id}`,
      headers: { cookie, "content-type": foreign.contentType },
      payload: foreign.payload,
    });
    expect(foreignRes.statusCode).toBe(400);
    expect(foreignRes.json<{ error: { field?: string } }>().error.field).toBe("photo_url");

    const own = multipartPayload(validFields({ photo_url: photoUrl }));
    const ownRes = await app.inject({
      method: "PUT",
      url: `/api/auctions/${id}`,
      headers: { cookie, "content-type": own.contentType },
      payload: own.payload,
    });
    expect(ownRes.statusCode).toBe(200);
    expect(ownRes.json<{ photoUrl: string }>().photoUrl).toBe(photoUrl);
  });

  it("replaces the photo when a new file is sent on edit", async () => {
    const cookie = await registerUser("photo-replace@example.com");
    const created = await createAuction(cookie);
    const id = created.json<{ id: string }>().id;
    const oldPhotoUrl = created.json<{ photoUrl: string }>().photoUrl;

    const { payload, contentType } = multipartPayload(validFields(), {
      filename: "new-photo.png",
      contentType: "image/png",
      data: await pngImage(32, 32),
    });
    const res = await app.inject({
      method: "PUT",
      url: `/api/auctions/${id}`,
      headers: { cookie, "content-type": contentType },
      payload,
    });
    expect(res.statusCode).toBe(200);
    const newPhotoUrl = res.json<{ photoUrl: string }>().photoUrl;
    expect(newPhotoUrl).toMatch(/^\/uploads\//);
    expect(newPhotoUrl).not.toBe(oldPhotoUrl);

    const served = await app.inject({ method: "GET", url: newPhotoUrl });
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-type"]).toContain("image/webp");
  });

  it("rejects a photo larger than 2 MB with a photo field error", async () => {
    const cookie = await registerUser("big-photo@example.com");
    const tooBig = new Uint8Array(2 * 1024 * 1024 + 1);

    const { payload, contentType } = multipartPayload(validFields(), {
      filename: "huge.png",
      contentType: "image/png",
      data: tooBig,
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/auctions",
      headers: { cookie, "content-type": contentType },
      payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string; field?: string } }>().error).toMatchObject({
      code: "VALIDATION_ERROR",
      field: "photo",
    });
  });
});
