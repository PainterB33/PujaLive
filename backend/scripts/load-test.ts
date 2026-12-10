import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { AuctionService } from "../src/application/auctions.js";
import { AuthService } from "../src/application/auth.js";
import { BidService } from "../src/application/bids.js";
import type { PhotoStorage } from "../src/application/ports.js";
import { parseEnv, type EnvConfig } from "../src/config/env.js";
import { SystemClock } from "../src/infrastructure/clock/system-clock.js";
import { createAuctionRepository } from "../src/infrastructure/db/auction-repository.js";
import { createBidRepository } from "../src/infrastructure/db/bid-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createSessionRepository } from "../src/infrastructure/db/session-repository.js";
import { createUserRepository } from "../src/infrastructure/db/user-repository.js";
import { auctions, sessions, users } from "../src/infrastructure/db/schema.js";
import { buildApp } from "../src/infrastructure/http/app.js";
import { SESSION_COOKIE_NAME } from "../src/infrastructure/http/cookies.js";
import { Argon2PasswordHasher } from "../src/infrastructure/security/password-hasher.js";
import { CryptoRandomSource } from "../src/infrastructure/security/crypto-random.js";
import { CryptoSessionTokens } from "../src/infrastructure/security/session-tokens.js";
import { SseHub } from "../src/infrastructure/sse/sse-hub.js";

/**
 * RNF-007 load probe (§9): `LOAD_TEST_CLIENTS` SSE readers watch one auction
 * while `LOAD_TEST_BIDS` authenticated bids are posted. For every bid we record
 * the instant the last client receives the `bid` event, measured from just
 * before the POST is sent.
 *
 * Modes:
 *  - local  (default): boots Postgres via Testcontainers and the real app with
 *    fake adapters (stub PhotoStorage, PAYMENT_PROVIDER=fake, EMAIL_PROVIDER=console).
 *  - remote: set LOAD_TEST_TARGET=remote and LOAD_TEST_BASE_URL=https://… . The
 *    script registers throwaway users through the public API and creates a real
 *    auction (real photo storage), so it measures the deployed path without a
 *    threshold.
 */

const CLIENTS = readInt("LOAD_TEST_CLIENTS", 50, 1, 500);
const BIDS = readInt("LOAD_TEST_BIDS", 30, 1, 500);
const BIDDER_SESSIONS = readInt("LOAD_TEST_BIDDER_SESSIONS", 8, 1, 50);
const TARGET = process.env.LOAD_TEST_TARGET === "remote" ? "remote" : "local";
const REMOTE_BASE_URL = process.env.LOAD_TEST_BASE_URL?.replace(/\/+$/, "") ?? "";
const OUT_DIR =
  process.env.LOAD_TEST_EVIDENCE_DIR ?? path.resolve(import.meta.dirname, "../../docs/evidence");
const BID_TIMEOUT_MS = readInt("LOAD_TEST_BID_TIMEOUT_MS", 10_000, 500, 120_000);
const REMOTE_STARTS_IN_MS = readInt("LOAD_TEST_STARTS_IN_MS", 30_000, 1_500, 300_000);
const STARTING_PRICE = 50_000;
const MIN_INCREMENT = 1_000;
const LOCAL_DURATION_SECONDS = 600;

interface Fixture {
  environment: "local" | "remote";
  baseUrl: string;
  auctionId: string;
  bidderCookies: string[];
  startingPrice: number;
  minIncrement: number;
  /** Remote auctions start as `scheduled`; measurement waits until this instant. */
  goLiveAtMs?: number;
  cleanup: () => Promise<void>;
}

interface BidRow {
  bid: number;
  seq: number;
  amount: number;
  latencyMs: number;
  status: number;
}

interface LoadReport {
  test: "RNF-007";
  environment: "local" | "remote";
  generatedAt: string;
  baseUrlHost: string;
  auctionId: string;
  clients: number;
  bids: number;
  bidderSessions: number;
  samplesMs: number[];
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
  targetMs: number | null;
  targetMet: boolean | null;
  rows: BidRow[];
}

function readInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function setCookiePairs(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = response.headers.get("set-cookie");
  return single ? [single] : [];
}

function sessionCookieFrom(response: Response): string {
  for (const pair of setCookiePairs(response)) {
    const nameValue = pair.split(";")[0] ?? "";
    const eq = nameValue.indexOf("=");
    if (eq > 0 && nameValue.slice(0, eq) === SESSION_COOKIE_NAME) {
      return `${SESSION_COOKIE_NAME}=${nameValue.slice(eq + 1)}`;
    }
  }
  throw new Error("register response did not include a session cookie");
}

async function registerRemoteUser(
  baseUrl: string,
  label: string,
): Promise<{ cookie: string; alias?: string }> {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: `Load Test ${label}`,
      email: `loadtest-${label}-${stamp}@example.com`,
      password: "load-test-password-123",
    }),
  });
  if (response.status !== 201) {
    const body = await response.text();
    throw new Error(`remote register ${label} failed: ${response.status} ${body}`);
  }
  const cookie = sessionCookieFrom(response);
  const body = (await response.json()) as { user?: { alias?: string } };
  return { cookie, alias: body.user?.alias };
}

async function createRemotePhoto(): Promise<Blob> {
  const { default: sharp } = await import("sharp");
  const data = await sharp({
    create: {
      width: 96,
      height: 96,
      channels: 3,
      background: { r: 255, g: 212, b: 0 },
    },
  })
    .webp()
    .toBuffer();
  return new Blob([new Uint8Array(data)], { type: "image/webp" });
}

async function createRemoteAuction(
  baseUrl: string,
  sellerCookie: string,
): Promise<{ auctionId: string; startsAtMs: number }> {
  // Remote cold starts can delay the request; keep a comfortable future margin.
  const startsAtMs = Date.now() + REMOTE_STARTS_IN_MS;
  const form = new FormData();
  form.append("title", "RNF-007 load test auction");
  form.append("description", "Temporary auction created by backend/scripts/load-test.ts");
  form.append("category", "other");
  form.append("starting_price", String(STARTING_PRICE));
  form.append("min_increment", String(MIN_INCREMENT));
  form.append("starts_at", new Date(startsAtMs).toISOString());
  form.append("duration_seconds", String(LOCAL_DURATION_SECONDS));
  form.append("photo", await createRemotePhoto(), "load-test.webp");

  const response = await fetch(`${baseUrl}/api/auctions`, {
    method: "POST",
    headers: { cookie: sellerCookie },
    body: form,
  });
  if (response.status !== 201) {
    const body = await response.text();
    throw new Error(`remote auction create failed: ${response.status} ${body}`);
  }
  const body = (await response.json()) as { id?: string };
  if (!body.id) throw new Error("remote auction create returned no id");
  return { auctionId: body.id, startsAtMs };
}

async function setupRemoteFixture(): Promise<Fixture> {
  if (!REMOTE_BASE_URL) {
    throw new Error("LOAD_TEST_TARGET=remote requires LOAD_TEST_BASE_URL");
  }

  const seller = await registerRemoteUser(REMOTE_BASE_URL, "seller");
  const bidderUsers = await Promise.all(
    Array.from({ length: BIDDER_SESSIONS }, (_, index) =>
      registerRemoteUser(REMOTE_BASE_URL, `bidder-${index}`),
    ),
  );
  const { auctionId, startsAtMs } = await createRemoteAuction(REMOTE_BASE_URL, seller.cookie);

  return {
    environment: "remote",
    baseUrl: REMOTE_BASE_URL,
    auctionId,
    bidderCookies: bidderUsers.map((user) => user.cookie),
    startingPrice: STARTING_PRICE,
    minIncrement: MIN_INCREMENT,
    goLiveAtMs: startsAtMs,
    cleanup: async () => {
      // Throwaway remote accounts/auction are left as normal data; there is no
      // delete API yet. They use unique example.com addresses.
    },
  };
}

const stubPhotoStorage: PhotoStorage = {
  store: () => Promise.resolve("/uploads/load-test.webp"),
  ownsUrl: () => true,
};

async function setupLocalFixture(): Promise<Fixture> {
  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer(
    "postgres:16-alpine",
  ).start();
  const uri = container.getConnectionUri();
  await runMigrations(uri);
  const conn: DbConnection = createDb(uri);
  const uploadDir = await mkdtemp(path.join(tmpdir(), "pujalive-load-test-"));

  const env: EnvConfig = parseEnv({
    NODE_ENV: "test",
    APP_BASE_URL: "http://localhost:3000",
    PAYMENT_PROVIDER: "fake",
    EMAIL_PROVIDER: "console",
    PHOTO_STORAGE: "local",
    DATABASE_URL: uri,
    LOCAL_UPLOAD_DIR: uploadDir,
    LOG_LEVEL: "warn",
  });

  const clock = new SystemClock();
  const tokens = new CryptoSessionTokens();
  const auth = new AuthService({
    users: createUserRepository(conn.db),
    sessions: createSessionRepository(conn.db),
    passwords: new Argon2PasswordHasher(),
    tokens,
    clock,
    random: new CryptoRandomSource(),
    sessionTtlMs: 60 * 60 * 1000,
    demoModeEnabled: false,
  });

  const now = Date.now();
  const [seller] = await conn.db
    .insert(users)
    .values({
      name: "Load Test Seller",
      alias: "load-test-seller",
      email: "load-test-seller@example.com",
    })
    .returning({ id: users.id });
  if (!seller) throw new Error("seller insert failed");

  const bidderCookies: string[] = [];
  for (let index = 0; index < BIDDER_SESSIONS; index += 1) {
    const [bidder] = await conn.db
      .insert(users)
      .values({
        name: `Load Test Bidder ${index}`,
        alias: `load-test-bidder-${index}`,
        email: `load-test-bidder-${index}@example.com`,
      })
      .returning({ id: users.id });
    if (!bidder) throw new Error("bidder insert failed");
    const { token, tokenHash } = tokens.issue();
    await conn.db.insert(sessions).values({
      userId: bidder.id,
      tokenHash,
      expiresAt: new Date(now + 60 * 60 * 1000),
    });
    bidderCookies.push(`${SESSION_COOKIE_NAME}=${token}`);
  }

  const [auction] = await conn.db
    .insert(auctions)
    .values({
      sellerId: seller.id,
      title: "RNF-007 load test auction",
      description: "Local auction created by backend/scripts/load-test.ts",
      category: "other",
      photoUrl: "/uploads/load-test.webp",
      startingPrice: STARTING_PRICE,
      minIncrement: MIN_INCREMENT,
      startsAt: new Date(now - 60_000),
      durationSeconds: LOCAL_DURATION_SECONDS,
      closesAt: new Date(now + LOCAL_DURATION_SECONDS * 1000),
      status: "live",
    })
    .returning({ id: auctions.id });
  if (!auction) throw new Error("auction insert failed");

  const hub = new SseHub();
  const auctionService = new AuctionService({
    auctions: createAuctionRepository(conn.db),
    clock,
  });
  const bidService = new BidService({
    bids: createBidRepository(conn.db),
    clock,
    events: hub,
    paymentProvider: "fake",
  });

  const app: FastifyInstance = await buildApp({
    env,
    auth,
    auctions: { service: auctionService, bids: bidService, photoStorage: stubPhotoStorage },
    sseHub: hub,
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  return {
    environment: "local",
    baseUrl: address,
    auctionId: auction.id,
    bidderCookies,
    startingPrice: STARTING_PRICE,
    minIncrement: MIN_INCREMENT,
    cleanup: async () => {
      await app.close();
      await conn.close();
      await rm(uploadDir, { recursive: true, force: true });
      await container.stop();
    },
  };
}

interface SseClient {
  lastSeq: number;
  lastBidAt: number;
  connect: (url: string) => Promise<void>;
  close: () => Promise<void>;
}

function createSseClient(): SseClient {
  const state = {
    lastSeq: 0,
    lastBidAt: 0,
    reader: null as ReadableStreamDefaultReader<Uint8Array> | null,
    decoder: new TextDecoder(),
    buffer: "",
    closed: false,
    ready: false,
  };

  const applySnapshot = (data: unknown): void => {
    const snapshot = data as {
      recentBids?: { seq?: number }[];
      auction?: { bidCount?: number };
    };
    const seqs = (snapshot.recentBids ?? [])
      .map((bid) => bid.seq ?? 0)
      .concat([snapshot.auction?.bidCount ?? 0]);
    const maxSeq = Math.max(0, ...seqs);
    if (maxSeq > state.lastSeq) {
      state.lastSeq = maxSeq;
      state.lastBidAt = performance.now();
    }
  };

  const applyBid = (data: unknown): void => {
    const bid = data as { seq?: number };
    const seq = bid.seq ?? 0;
    if (seq > state.lastSeq) {
      state.lastSeq = seq;
      state.lastBidAt = performance.now();
    }
  };

  const handleBlock = (block: string): void => {
    let event = "";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!event || !data) return;
    try {
      const parsed = JSON.parse(data) as unknown;
      if (event === "snapshot") {
        state.ready = true;
        applySnapshot(parsed);
      } else if (event === "bid") {
        applyBid(parsed);
      }
    } catch {
      // Ignore malformed frames; the stream stays authoritative.
    }
  };

  const pump = async (): Promise<void> => {
    const reader = state.reader;
    if (!reader) return;
    try {
      while (!state.closed) {
        const result = await reader.read();
        if (result.done) break;
        state.buffer += state.decoder.decode(result.value, { stream: true });
        let index = state.buffer.indexOf("\n\n");
        while (index >= 0) {
          const block = state.buffer.slice(0, index);
          state.buffer = state.buffer.slice(index + 2);
          handleBlock(block);
          index = state.buffer.indexOf("\n\n");
        }
      }
    } catch {
      // Reader errors surface as closed streams; measurement will time out.
    }
  };

  return {
    get lastSeq() {
      return state.lastSeq;
    },
    get lastBidAt() {
      return state.lastBidAt;
    },
    async connect(url) {
      const response = await fetch(url);
      if (!response.ok || !response.body) {
        throw new Error(`SSE connect failed: ${response.status}`);
      }
      state.reader = response.body.getReader();
      void pump();
      const deadline = performance.now() + 10_000;
      while (performance.now() < deadline) {
        if (state.ready) return;
        await sleep(10);
      }
      throw new Error("SSE snapshot timeout");
    },
    async close() {
      state.closed = true;
      await state.reader?.cancel().catch(() => undefined);
    },
  };
}

async function waitForAllClients(
  clients: SseClient[],
  seq: number,
  sentAt: number,
): Promise<number> {
  const deadline = performance.now() + BID_TIMEOUT_MS;
  while (performance.now() < deadline) {
    const ready = clients.every((client) => client.lastSeq >= seq && client.lastBidAt >= sentAt);
    if (ready) {
      return Math.max(...clients.map((client) => client.lastBidAt));
    }
    await sleep(5);
  }
  throw new Error(`timeout waiting for bid seq ${seq} on all ${clients.length} clients`);
}

async function runMeasurement(fixture: Fixture): Promise<LoadReport> {
  const clients: SseClient[] = [];
  try {
    for (let index = 0; index < CLIENTS; index += 1) {
      const client = createSseClient();
      await client.connect(`${fixture.baseUrl}/api/auctions/${fixture.auctionId}/stream`);
      clients.push(client);
    }

    // Let every snapshot land before the first measured bid.
    await sleep(150);

    let nextAmount = fixture.startingPrice;
    const rows: BidRow[] = [];

    for (let bid = 1; bid <= BIDS; bid += 1) {
      const amount = nextAmount;
      const cookie = fixture.bidderCookies[(bid - 1) % fixture.bidderCookies.length];
      if (!cookie) throw new Error("no bidder session available");

      const sentAt = performance.now();
      const response = await fetch(`${fixture.baseUrl}/api/auctions/${fixture.auctionId}/bids`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ amount }),
      });
      const body = (await response.json().catch(() => null)) as {
        seq?: number;
        currentPrice?: number;
      } | null;
      if (response.status !== 201 || !body?.seq) {
        throw new Error(`bid ${bid} rejected: ${response.status} ${JSON.stringify(body)}`);
      }

      nextAmount = (body.currentPrice ?? amount) + fixture.minIncrement;
      const lastAt = await waitForAllClients(clients, body.seq, sentAt);
      rows.push({
        bid,
        seq: body.seq,
        amount,
        latencyMs: round2(lastAt - sentAt),
        status: response.status,
      });
    }

    const samples = rows.map((row) => row.latencyMs).sort((a, b) => a - b);
    const mean = samples.reduce((sum, value) => sum + value, 0) / Math.max(1, samples.length);
    const p95 = percentile(samples, 95);
    const isLocal = fixture.environment === "local";

    return {
      test: "RNF-007",
      environment: fixture.environment,
      generatedAt: new Date().toISOString(),
      baseUrlHost: new URL(fixture.baseUrl).host,
      auctionId: fixture.auctionId,
      clients: CLIENTS,
      bids: BIDS,
      bidderSessions: fixture.bidderCookies.length,
      samplesMs: samples,
      p50Ms: round2(percentile(samples, 50)),
      p95Ms: round2(p95),
      p99Ms: round2(percentile(samples, 99)),
      minMs: round2(samples[0] ?? 0),
      maxMs: round2(samples.at(-1) ?? 0),
      meanMs: round2(mean),
      targetMs: isLocal ? 1_000 : null,
      targetMet: isLocal ? p95 < 1_000 : null,
      rows,
    };
  } finally {
    await Promise.all(clients.map((client) => client.close()));
  }
}

function csvEscape(value: string | number): string {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function reportCsv(report: LoadReport): string {
  const lines = ["bid,seq,amount,latency_ms,status"];
  for (const row of report.rows) {
    lines.push([row.bid, row.seq, row.amount, row.latencyMs, row.status].map(csvEscape).join(","));
  }
  return `${lines.join("\n")}\n`;
}

function chartSvg(report: LoadReport): string {
  const width = 900;
  const height = 320;
  const pad = { top: 28, right: 24, bottom: 42, left: 64 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const maxLatency = Math.max(100, report.p99Ms * 1.15, report.maxMs * 1.05);
  const x = (index: number) => pad.left + (index / Math.max(1, report.rows.length - 1)) * plotW;
  const y = (value: number) => pad.top + plotH - (value / maxLatency) * plotH;
  const points = report.rows
    .map((row, index) => `${x(index).toFixed(1)},${y(row.latencyMs).toFixed(1)}`)
    .join(" ");
  const targetOffScale = report.targetMs !== null && report.targetMs > maxLatency;
  const targetY =
    report.targetMs === null ? null : targetOffScale ? pad.top + 8 : y(report.targetMs);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="${pad.left}" y="20" font-family="monospace" font-size="16" font-weight="700">RNF-007 bid → ${report.clients} clients (${report.environment})</text>`,
    `<line x1="${pad.left}" y1="${pad.top + plotH}" x2="${pad.left + plotW}" y2="${pad.top + plotH}" stroke="#0a1633" stroke-width="2"/>`,
    `<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + plotH}" stroke="#0a1633" stroke-width="2"/>`,
    targetY === null
      ? ""
      : `<line x1="${pad.left}" y1="${targetY}" x2="${pad.left + plotW}" y2="${targetY}" stroke="#d7191c" stroke-width="2" stroke-dasharray="6 4"/>`,
    targetOffScale && report.targetMs !== null
      ? `<text x="${pad.left + plotW - 4}" y="${pad.top + 30}" font-family="monospace" font-size="11" text-anchor="end" fill="#d7191c">target ${report.targetMs} ms (off scale)</text>`
      : "",
    `<polyline points="${points}" fill="none" stroke="#0a1633" stroke-width="2"/>`,
    `<text x="${pad.left}" y="${height - 12}" font-family="monospace" font-size="11">bid #</text>`,
    `<text x="${pad.left + plotW}" y="${height - 12}" font-family="monospace" font-size="11" text-anchor="end">${report.rows.length}</text>`,
    `<text x="12" y="${pad.top + plotH}" font-family="monospace" font-size="11" text-anchor="middle" transform="rotate(-90 12 ${pad.top + plotH / 2})">ms</text>`,
    `<text x="${pad.left + plotW - 4}" y="${pad.top + 14}" font-family="monospace" font-size="11" text-anchor="end">max ${report.maxMs} ms</text>`,
    `<text x="${pad.left + 4}" y="${pad.top + plotH - 6}" font-family="monospace" font-size="11">p50 ${report.p50Ms} · p95 ${report.p95Ms} · p99 ${report.p99Ms}</text>`,
    `</svg>`,
  ].join("\n");
}

async function writeEvidence(report: LoadReport): Promise<void> {
  await mkdir(OUT_DIR, { recursive: true });
  const suffix = report.environment;
  await writeFile(path.join(OUT_DIR, `f3-rnf007-latency-${suffix}.csv`), reportCsv(report));
  await writeFile(
    path.join(OUT_DIR, `f3-rnf007-latency-${suffix}.json`),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await writeFile(path.join(OUT_DIR, `f3-rnf007-latency-${suffix}.svg`), chartSvg(report));
}

async function main(): Promise<void> {
  const fixture = TARGET === "remote" ? await setupRemoteFixture() : await setupLocalFixture();
  try {
    if (fixture.goLiveAtMs !== undefined) {
      // Remote auctions are created as `scheduled`; wait for starts_at.
      await sleep(Math.max(0, fixture.goLiveAtMs - Date.now()) + 300);
    }

    const report = await runMeasurement(fixture);
    await writeEvidence(report);

    console.log(
      `[RNF-007] ${report.environment}: clients=${report.clients} bids=${report.bids} ` +
        `p50=${report.p50Ms}ms p95=${report.p95Ms}ms p99=${report.p99Ms}ms ` +
        `min=${report.minMs}ms max=${report.maxMs}ms`,
    );
    console.log(`[RNF-007] evidence written to ${OUT_DIR}`);
    if (report.targetMet === false) {
      console.error(`[RNF-007] local target p95 < 1000ms not met (p95=${report.p95Ms}ms)`);
      process.exitCode = 1;
    }
  } finally {
    await fixture.cleanup();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
