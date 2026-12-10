import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { AuctionService } from "../src/application/auctions.js";
import { BidService } from "../src/application/bids.js";
import { parseEnv, type EnvConfig } from "../src/config/env.js";
import { SystemClock } from "../src/infrastructure/clock/system-clock.js";
import { createAuctionRepository } from "../src/infrastructure/db/auction-repository.js";
import { createBidRepository } from "../src/infrastructure/db/bid-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { auctions, users } from "../src/infrastructure/db/schema.js";
import { buildApp } from "../src/infrastructure/http/app.js";
import type { PhotoStorage } from "../src/application/ports.js";
import { SseHub } from "../src/infrastructure/sse/sse-hub.js";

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

interface SseMessage {
  event: string;
  data: string;
}

function parseSse(text: string): SseMessage[] {
  const messages: SseMessage[] = [];
  for (const block of text.split("\n\n")) {
    const event = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    if (event && data) {
      messages.push({ event, data });
    }
  }
  return messages;
}

async function collectUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  wantedEvents: string[],
  timeoutMs = 5_000,
): Promise<SseMessage[]> {
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`SSE timeout waiting for ${wantedEvents.join(",")}`)),
          remaining,
        ),
      ),
    ]);
    if (result.done) {
      throw new Error("SSE stream closed before expected events");
    }
    text += decoder.decode(result.value, { stream: true });
    const messages = parseSse(text);
    if (wantedEvents.every((event) => messages.some((message) => message.event === event))) {
      return messages;
    }
  }
  throw new Error(`SSE timeout waiting for ${wantedEvents.join(",")}`);
}

describe("SseHub", () => {
  it("fans events out per auction and tracks viewer counts", () => {
    const hub = new SseHub();
    const received: string[] = [];
    const unsubscribe = hub.subscribe("auction-1", {
      send: (event, data) => {
        received.push(`${event}:${JSON.stringify(data)}`);
        return true;
      },
    });

    expect(hub.viewerCount("auction-1")).toBe(1);
    hub.notifyViewersChanged("auction-1");
    hub.publish({ type: "bid", auctionId: "auction-1", data: { amount: 50_000 } });
    hub.publish({ type: "status", auctionId: "auction-2", data: { status: "live" } });

    expect(received).toEqual(['viewers:{"viewers":1}', 'bid:{"amount":50000}']);

    unsubscribe();
    expect(hub.viewerCount("auction-1")).toBe(0);
  });
});

describe("GET /api/auctions/:id/stream (§5.3, RF-005)", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let uploadDir: string;
  let app: FastifyInstance;
  let address: string;
  let auctionId: string;
  let bidderId: string;
  let bidService: BidService;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    const uri = container.getConnectionUri();
    await runMigrations(uri);
    uploadDir = await mkdtemp(path.join(tmpdir(), "pujalive-sse-"));
    conn = createDb(uri);
    const env: EnvConfig = parseEnv({
      ...BASE_ENV,
      DATABASE_URL: uri,
      LOCAL_UPLOAD_DIR: uploadDir,
    });
    const clock = new SystemClock();
    const hub = new SseHub();

    const [seller] = await conn.db
      .insert(users)
      .values({
        name: "Stream Seller",
        alias: "stream-seller",
        email: "stream-seller@example.com",
      })
      .returning({ id: users.id });
    const [bidder] = await conn.db
      .insert(users)
      .values({
        name: "Stream Bidder",
        alias: "stream-bidder",
        email: "stream-bidder@example.com",
      })
      .returning({ id: users.id });
    if (!seller || !bidder) throw new Error("user insert failed");
    bidderId = bidder.id;

    const now = Date.now();
    const [auction] = await conn.db
      .insert(auctions)
      .values({
        sellerId: seller.id,
        title: "Live stream auction",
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
    if (!auction) throw new Error("auction insert failed");
    auctionId = auction.id;

    const auctionService = new AuctionService({
      auctions: createAuctionRepository(conn.db),
      clock,
    });
    bidService = new BidService({
      bids: createBidRepository(conn.db),
      clock,
      events: hub,
      paymentProvider: "fake",
    });

    app = await buildApp({
      env,
      auctions: {
        service: auctionService,
        bids: bidService,
        photoStorage: stubPhotoStorage,
      },
      sseHub: hub,
    });
    address = await app.listen({ port: 0, host: "127.0.0.1" });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await conn?.close();
    await rm(uploadDir, { recursive: true, force: true });
    await container?.stop();
  });

  it("returns 404 for an unknown auction stream", async () => {
    const response = await fetch(`${address}/api/auctions/${crypto.randomUUID()}/stream`);
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ error: { code: "NOT_FOUND" } });
  });

  it("sends snapshot, live bid events and viewer counts without internal ids", async () => {
    const controller = new AbortController();
    const response = await fetch(`${address}/api/auctions/${auctionId}/stream`, {
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) return;

    try {
      const initial = await collectUntil(reader, ["snapshot", "viewers"]);
      const snapshotMessage = initial.find((message) => message.event === "snapshot");
      expect(snapshotMessage).toBeDefined();
      const snapshot = JSON.parse(snapshotMessage!.data) as {
        auction: {
          id: string;
          status: string;
          currentPrice: number | null;
          bidCount: number;
          leaderAlias: string | null;
          serverNow: string;
        };
        recentBids: unknown[];
        viewers: number;
      };
      expect(snapshot.auction.id).toBe(auctionId);
      expect(snapshot.auction.status).toBe("live");
      expect(snapshot.auction.currentPrice).toBeNull();
      expect(snapshot.auction.bidCount).toBe(0);
      expect(snapshot.auction.leaderAlias).toBeNull();
      expect(snapshot.recentBids).toEqual([]);
      expect(snapshot.viewers).toBe(1);
      expect(Date.parse(snapshot.auction.serverNow)).not.toBeNaN();

      await bidService.placeBid(bidderId, auctionId, 50_000);

      const afterBid = await collectUntil(reader, ["bid"]);
      const bidMessage = afterBid.find((message) => message.event === "bid");
      expect(bidMessage).toBeDefined();
      const bid = JSON.parse(bidMessage!.data) as Record<string, unknown>;
      expect(bid).toMatchObject({
        bidderAlias: "stream-bidder",
        amount: 50_000,
        seq: 1,
        currentPrice: 50_000,
      });
      expect(bid).not.toHaveProperty("bidderId");

      const secondController = new AbortController();
      const secondResponse = await fetch(`${address}/api/auctions/${auctionId}/stream`, {
        signal: secondController.signal,
      });
      expect(secondResponse.status).toBe(200);
      const secondReader = secondResponse.body?.getReader();
      expect(secondReader).toBeDefined();
      if (!secondReader) return;

      try {
        const secondInitial = await collectUntil(secondReader, ["snapshot", "viewers"]);
        const secondSnapshotMessage = secondInitial.find((message) => message.event === "snapshot");
        const secondSnapshot = JSON.parse(secondSnapshotMessage!.data) as {
          recentBids: { bidderAlias: string; amount: number; seq: number }[];
          viewers: number;
        };
        expect(secondSnapshot.viewers).toBe(2);
        expect(secondSnapshot.recentBids).toHaveLength(1);
        expect(secondSnapshot.recentBids[0]).toMatchObject({
          bidderAlias: "stream-bidder",
          amount: 50_000,
          seq: 1,
        });
      } finally {
        secondController.abort();
      }

      const viewerUpdates: { viewers: number }[] = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const afterDisconnect = await collectUntil(reader, ["viewers"]);
        viewerUpdates.push(
          ...afterDisconnect
            .filter((message) => message.event === "viewers")
            .map((message) => JSON.parse(message.data) as { viewers: number }),
        );
        if (viewerUpdates.at(-1)?.viewers === 1) break;
      }
      expect(viewerUpdates.at(-1)?.viewers).toBe(1);
    } finally {
      controller.abort();
    }
  }, 20_000);
});
