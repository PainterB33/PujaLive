import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { AuctionService } from "../src/application/auctions.js";
import { BidService } from "../src/application/bids.js";
import type { PhotoStorage } from "../src/application/ports.js";
import { parseEnv, type EnvConfig } from "../src/config/env.js";
import { SystemClock } from "../src/infrastructure/clock/system-clock.js";
import { createAuctionRepository } from "../src/infrastructure/db/auction-repository.js";
import { createBidRepository } from "../src/infrastructure/db/bid-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { auctions, bids, users } from "../src/infrastructure/db/schema.js";
import { buildApp } from "../src/infrastructure/http/app.js";
import { SseHub } from "../src/infrastructure/sse/sse-hub.js";

/**
 * RNF-008 (§9, RF-005): restart the backend in the middle of a live auction.
 * The confirmed bid must survive in Postgres, the new process must serve the
 * same auction state through a fresh SSE snapshot, and simulated clients must
 * reconnect in under 15 s. Evidence is written to docs/evidence/.
 */

const RECONNECT_LIMIT_MS = 15_000;
const STARTING_PRICE = 50_000;
const MIN_INCREMENT = 5_000;

const stubPhotoStorage: PhotoStorage = {
  store: () => Promise.resolve("/uploads/stub.webp"),
  ownsUrl: () => true,
};

interface SseMessage {
  event: string;
  data: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseBlock(block: string): SseMessage | null {
  let event = "";
  let data = "";
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trim();
  }
  return event && data ? { event, data } : null;
}

/** Minimal SSE client: buffers complete blocks and lets tests await predicates. */
class TestSseClient {
  private controller: AbortController | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private pumpPromise: Promise<void> | null = null;
  private decoder = new TextDecoder();
  private pending = "";
  private messages: SseMessage[] = [];
  private streamClosed = false;

  async connect(url: string, readyTimeoutMs = 10_000): Promise<void> {
    await this.open(url, readyTimeoutMs);
  }

  private async open(url: string, readyTimeoutMs: number): Promise<void> {
    this.controller?.abort();
    if (this.pumpPromise) await this.pumpPromise;

    this.controller = new AbortController();
    this.pending = "";
    this.messages = [];
    this.streamClosed = false;

    const response = await fetch(url, { signal: this.controller.signal });
    if (!response.ok || !response.body) {
      throw new Error(`SSE connect failed: ${response.status}`);
    }
    const reader = response.body.getReader();
    this.reader = reader;
    this.pumpPromise = this.pump(reader);
    await this.waitFor((message) => message.event === "snapshot", readyTimeoutMs);
  }

  private async pump(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        this.pending += this.decoder.decode(result.value, { stream: true });
        let index = this.pending.indexOf("\n\n");
        while (index >= 0) {
          const block = this.pending.slice(0, index);
          this.pending = this.pending.slice(index + 2);
          const message = parseBlock(block);
          if (message) this.messages.push(message);
          index = this.pending.indexOf("\n\n");
        }
      }
    } catch {
      // Abort/close ends the pump; reconnect logic decides what to do next.
    } finally {
      this.streamClosed = true;
    }
  }

  async waitFor(
    predicate: (message: SseMessage) => boolean,
    timeoutMs = 10_000,
  ): Promise<SseMessage> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.messages.find(predicate);
      if (found) return found;
      if (this.streamClosed) throw new Error("SSE stream closed before expected event");
      await sleep(10);
    }
    throw new Error("SSE waitFor timeout");
  }

  snapshot(): Record<string, unknown> | null {
    const message = this.messages.find((item) => item.event === "snapshot");
    if (!message) return null;
    return JSON.parse(message.data) as Record<string, unknown>;
  }

  /** Reconnect loop similar to EventSource: retry until snapshot or deadline. */
  async reconnect(url: string, sinceMs: number, timeoutMs: number): Promise<number> {
    const deadline = sinceMs + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`SSE reconnect timeout after ${timeoutMs}ms`);
      }
      try {
        await this.open(url, Math.min(10_000, remaining));
        return Date.now() - sinceMs;
      } catch {
        await sleep(100);
      }
    }
  }

  async close(): Promise<void> {
    this.controller?.abort();
    if (this.pumpPromise) await this.pumpPromise;
  }
}

interface ServerHandle {
  app: FastifyInstance;
  address: string;
  bidService: BidService;
}

interface ResilienceReport {
  test: "RNF-008";
  generatedAt: string;
  auctionId: string;
  confirmedBidsBeforeRestart: number;
  confirmedBidsAfterRestart: number;
  clients: number;
  reconnectMs: number[];
  maxReconnectMs: number;
  reconnectLimitMs: number;
  bidsPreserved: boolean;
  liveAfterRestart: boolean;
  passed: boolean;
}

describe("RNF-008 resilience: backend restart during a live auction", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let uploadDir: string;
  let env: EnvConfig;
  let auctionId: string;
  let sellerId: string;
  let bidderIds: string[] = [];
  let report: ResilienceReport | null = null;
  const openServers: FastifyInstance[] = [];

  async function startServer(port: number): Promise<ServerHandle> {
    const clock = new SystemClock();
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
    const app = await buildApp({
      env,
      auctions: { service: auctionService, bids: bidService, photoStorage: stubPhotoStorage },
      sseHub: hub,
    });
    openServers.push(app);
    const address = await app.listen({ port, host: "127.0.0.1" });
    return { app, address, bidService };
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    const uri = container.getConnectionUri();
    await runMigrations(uri);
    conn = createDb(uri);
    uploadDir = await mkdtemp(path.join(tmpdir(), "pujalive-resilience-"));
    env = parseEnv({
      NODE_ENV: "test",
      APP_BASE_URL: "http://localhost:3000",
      PUBLIC_API_BASE_URL: "/api",
      PAYMENT_PROVIDER: "fake",
      EMAIL_PROVIDER: "console",
      PHOTO_STORAGE: "local",
      DATABASE_URL: uri,
      LOCAL_UPLOAD_DIR: uploadDir,
      LOG_LEVEL: "warn",
    });

    const makeUser = async (alias: string) => {
      const [user] = await conn.db
        .insert(users)
        .values({ name: alias, alias, email: `${alias}@example.com` })
        .returning({ id: users.id });
      if (!user) throw new Error("user insert failed");
      return user.id;
    };

    sellerId = await makeUser("resilience-seller");
    bidderIds = [await makeUser("resilience-bidder-1"), await makeUser("resilience-bidder-2")];

    const now = Date.now();
    const [auction] = await conn.db
      .insert(auctions)
      .values({
        sellerId,
        title: "Resilience demo auction",
        description: "x",
        category: "other",
        photoUrl: "/uploads/x.webp",
        startingPrice: STARTING_PRICE,
        minIncrement: MIN_INCREMENT,
        startsAt: new Date(now - 60_000),
        durationSeconds: 600,
        closesAt: new Date(now + 10 * 60_000),
        status: "live",
      })
      .returning({ id: auctions.id });
    if (!auction) throw new Error("auction insert failed");
    auctionId = auction.id;
  }, 120_000);

  afterAll(async () => {
    if (report) {
      const evidenceDir = path.resolve(import.meta.dirname, "../../docs/evidence");
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(
        path.join(evidenceDir, "f3-rnf008-resilience.json"),
        `${JSON.stringify(report, null, 2)}\n`,
      );
      writeFileSync(
        path.join(evidenceDir, "f3-rnf008-resilience.md"),
        [
          "# F3 · RNF-008 resiliencia tras reinicio",
          "",
          `- Generado: ${report.generatedAt}`,
          `- Subasta: \`${report.auctionId}\``,
          `- Pujas confirmadas antes del reinicio: ${report.confirmedBidsBeforeRestart}`,
          `- Pujas confirmadas después del reinicio: ${report.confirmedBidsAfterRestart}`,
          `- Clientes SSE: ${report.clients}`,
          `- Reconexión máxima: ${report.maxReconnectMs} ms (límite ${report.reconnectLimitMs} ms)`,
          `- Pujas preservadas: ${report.bidsPreserved ? "sí" : "no"}`,
          `- Subasta viva tras reinicio: ${report.liveAfterRestart ? "sí" : "no"}`,
          `- Resultado: ${report.passed ? "OK" : "FALLO"}`,
          "",
        ].join("\n"),
      );
    }

    for (const app of openServers.splice(0)) {
      await app.close().catch(() => undefined);
    }
    await conn?.close();
    await rm(uploadDir, { recursive: true, force: true });
    await container?.stop();
  }, 120_000);

  it(
    "preserves confirmed bids and reconnects SSE clients in < 15 s",
    { timeout: 90_000 },
    async () => {
      const server1 = await startServer(0);
      const port = Number(new URL(server1.address).port);
      const streamUrl = `http://127.0.0.1:${port}/api/auctions/${auctionId}/stream`;

      const clients = [new TestSseClient(), new TestSseClient()];
      await Promise.all(clients.map((client) => client.connect(streamUrl)));

      // Confirmed bid #1 through the real use case (transaction + publish).
      const first = await server1.bidService.placeBid(
        bidderIds[0] ?? "",
        auctionId,
        STARTING_PRICE,
      );
      expect(first.seq).toBe(1);
      await Promise.all(
        clients.map((client) =>
          client.waitFor(
            (message) =>
              message.event === "bid" &&
              (JSON.parse(message.data) as { seq?: number }).seq === first.seq,
          ),
        ),
      );

      // Restart: same port so clients can retry the exact same stream URL.
      // Closing the app and dropping the client sockets together mimics a process
      // restart (the OS resets the connections while the server shuts down).
      const restartedAt = Date.now();
      const closing = server1.app.close();
      await Promise.all(clients.map((client) => client.close()));
      await closing;
      const server2Promise = startServer(port);
      const reconnectPromise = Promise.all(
        clients.map((client) => client.reconnect(streamUrl, restartedAt, RECONNECT_LIMIT_MS)),
      );
      const server2 = await server2Promise;
      const reconnectMs = await reconnectPromise;

      const maxReconnectMs = Math.max(...reconnectMs);

      // Every reconnected client must receive a snapshot with the confirmed bid.
      const snapshots = clients.map((client) => client.snapshot());
      const bidsPreserved = snapshots.every((snapshot) => {
        const detail = snapshot?.auction as
          | { bidCount?: number; currentPrice?: number | null; leaderAlias?: string | null }
          | undefined;
        const recent = (snapshot?.recentBids ?? []) as { seq?: number; amount?: number }[];
        return (
          detail?.bidCount === 1 &&
          detail.currentPrice === STARTING_PRICE &&
          detail.leaderAlias === "resilience-bidder-1" &&
          recent.some((bid) => bid.seq === 1 && bid.amount === STARTING_PRICE)
        );
      });

      const persistedBids = await conn.db.select().from(bids).where(eq(bids.auctionId, auctionId));
      const auctionRow = (
        await conn.db.select().from(auctions).where(eq(auctions.id, auctionId))
      )[0];
      const dbPreserved =
        persistedBids.length === 1 &&
        persistedBids[0]?.seq === 1 &&
        persistedBids[0]?.amount === STARTING_PRICE &&
        auctionRow?.bidCount === 1 &&
        auctionRow.currentPrice === STARTING_PRICE &&
        auctionRow.leaderId === bidderIds[0];

      // The restarted backend still accepts new bids and streams them live.
      const second = await server2.bidService.placeBid(
        bidderIds[1] ?? "",
        auctionId,
        STARTING_PRICE + MIN_INCREMENT,
      );
      expect(second.seq).toBe(2);
      await Promise.all(
        clients.map((client) =>
          client.waitFor(
            (message) =>
              message.event === "bid" &&
              (JSON.parse(message.data) as { seq?: number }).seq === second.seq,
          ),
        ),
      );
      const finalBids = await conn.db.select().from(bids).where(eq(bids.auctionId, auctionId));
      const liveAfterRestart = finalBids.length === 2 && second.currentPrice === 55_000;

      report = {
        test: "RNF-008",
        generatedAt: new Date().toISOString(),
        auctionId,
        confirmedBidsBeforeRestart: 1,
        confirmedBidsAfterRestart: finalBids.length,
        clients: clients.length,
        reconnectMs,
        maxReconnectMs,
        reconnectLimitMs: RECONNECT_LIMIT_MS,
        bidsPreserved: bidsPreserved && dbPreserved,
        liveAfterRestart,
        passed:
          bidsPreserved && dbPreserved && liveAfterRestart && maxReconnectMs < RECONNECT_LIMIT_MS,
      };

      expect(maxReconnectMs).toBeLessThan(RECONNECT_LIMIT_MS);
      expect(bidsPreserved).toBe(true);
      expect(dbPreserved).toBe(true);
      expect(liveAfterRestart).toBe(true);

      await Promise.all(clients.map((client) => client.close()));
      expect(server2.address).toBe(server1.address);
    },
  );
});
