import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { parseEnv } from "../src/config/env.js";
import { createDb } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import {
  auctions,
  bids,
  paymentEvents,
  payments,
  sessions,
  users,
} from "../src/infrastructure/db/schema.js";
import { buildApp } from "../src/infrastructure/http/app.js";

describe("Database migrations and Postgres connectivity", () => {
  let container: StartedPostgreSqlContainer;
  let connectionUri: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    connectionUri = container.getConnectionUri();
  }, 60_000);

  afterAll(async () => {
    if (container) {
      await container.stop();
    }
  });

  it("applies migrations from an empty database and serializes concurrent runs", async () => {
    await Promise.all([runMigrations(connectionUri), runMigrations(connectionUri)]);

    const conn = createDb(connectionUri);
    try {
      expect(await conn.checkHealth()).toBe(true);

      const [inserted] = await conn.db
        .insert(users)
        .values({
          name: "Thomas",
          alias: "thomas-1001",
          email: "thomas@example.com",
          passwordHash: null,
          isDemo: true,
        })
        .returning();

      expect(inserted?.email).toBe("thomas@example.com");
      expect(inserted?.isDemo).toBe(true);

      // Uppercase email violates users_email_lowercase_check
      await expect(
        conn.db.insert(users).values({
          name: "Upper",
          alias: "upper-1002",
          email: "UPPER@example.com",
        }),
      ).rejects.toThrow();

      // Duplicate alias violates users_alias_unique
      await expect(
        conn.db.insert(users).values({
          name: "DupAlias",
          alias: "thomas-1001",
          email: "other@example.com",
        }),
      ).rejects.toThrow();
    } finally {
      await conn.close();
    }
  });

  it("creates sessions and auctions with their constraints", async () => {
    const conn = createDb(connectionUri);
    try {
      const [seller] = await conn.db
        .insert(users)
        .values({
          name: "Seller",
          alias: "seller-2001",
          email: "seller@example.com",
        })
        .returning();
      if (!seller) throw new Error("seller insert failed");

      const startsAt = new Date(Date.now() + 60_000);
      const [auction] = await conn.db
        .insert(auctions)
        .values({
          sellerId: seller.id,
          title: "Mechanical keyboard",
          description: "Hot-swap, RGB",
          category: "electronics",
          photoUrl: "/uploads/keyboard.webp",
          startingPrice: 50_000,
          minIncrement: 5_000,
          startsAt,
          durationSeconds: 300,
          closesAt: new Date(startsAt.getTime() + 300_000),
        })
        .returning();
      expect(auction?.status).toBe("scheduled");
      expect(auction?.bidCount).toBe(0);

      // Invalid status violates auctions_status_check
      await expect(
        conn.db.insert(auctions).values({
          sellerId: seller.id,
          title: "Bad status",
          description: "x",
          category: "other",
          photoUrl: "/uploads/x.webp",
          startingPrice: 50_000,
          minIncrement: 5_000,
          startsAt,
          durationSeconds: 300,
          closesAt: new Date(startsAt.getTime() + 300_000),
          status: "bogus",
        }),
      ).rejects.toThrow();

      // Price below RN-10 minimum violates auctions_starting_price_check
      await expect(
        conn.db.insert(auctions).values({
          sellerId: seller.id,
          title: "Cheap",
          description: "x",
          category: "other",
          photoUrl: "/uploads/x.webp",
          startingPrice: 100,
          minIncrement: 5_000,
          startsAt,
          durationSeconds: 300,
          closesAt: new Date(startsAt.getTime() + 300_000),
        }),
      ).rejects.toThrow();

      const expiresAt = new Date(Date.now() + 7 * 24 * 3600_000);
      await conn.db.insert(sessions).values({
        userId: seller.id,
        tokenHash: "a".repeat(64),
        expiresAt,
      });

      // Duplicate token_hash violates sessions_token_hash_unique
      await expect(
        conn.db.insert(sessions).values({
          userId: seller.id,
          tokenHash: "a".repeat(64),
          expiresAt,
        }),
      ).rejects.toThrow();

      // Title trigram index exists for ILIKE search (guide §6)
      const { rows } = await conn.pool.query<{ indexname: string }>(
        "SELECT indexname FROM pg_indexes WHERE tablename = 'auctions'",
      );
      expect(rows.map((r) => r.indexname)).toContain("auctions_title_trgm_idx");
    } finally {
      await conn.close();
    }
  });

  it("creates bids, payments and payment_events with their constraints", async () => {
    const conn = createDb(connectionUri);
    try {
      const [seller, bidder, winner] = await Promise.all(
        ["bid-seller", "bid-bidder", "bid-winner"].map((alias) =>
          conn.db
            .insert(users)
            .values({ name: alias, alias, email: `${alias}@example.com` })
            .returning()
            .then((rows) => rows[0]),
        ),
      );
      if (!seller || !bidder || !winner) throw new Error("user inserts failed");

      const startsAt = new Date(Date.now() - 60_000);
      const [auction] = await conn.db
        .insert(auctions)
        .values({
          sellerId: seller.id,
          title: "Auction for bids",
          description: "x",
          category: "other",
          photoUrl: "/uploads/x.webp",
          startingPrice: 50_000,
          minIncrement: 5_000,
          startsAt,
          durationSeconds: 300,
          closesAt: new Date(startsAt.getTime() + 300_000),
          status: "live",
        })
        .returning();
      if (!auction) throw new Error("auction insert failed");

      await conn.db.insert(bids).values({
        auctionId: auction.id,
        bidderId: bidder.id,
        amount: 50_000,
        seq: 1,
      });

      // Duplicate (auction_id, amount) violates bids_auction_id_amount_unique
      await expect(
        conn.db.insert(bids).values({
          auctionId: auction.id,
          bidderId: winner.id,
          amount: 50_000,
          seq: 2,
        }),
      ).rejects.toThrow();

      // Duplicate (auction_id, seq) violates bids_auction_id_seq_unique
      await expect(
        conn.db.insert(bids).values({
          auctionId: auction.id,
          bidderId: winner.id,
          amount: 55_000,
          seq: 1,
        }),
      ).rejects.toThrow();

      // Amount below RN-10 minimum violates bids_amount_check
      await expect(
        conn.db.insert(bids).values({
          auctionId: auction.id,
          bidderId: winner.id,
          amount: 100,
          seq: 3,
        }),
      ).rejects.toThrow();

      // seq must start at 1 (bids_seq_check)
      await expect(
        conn.db.insert(bids).values({
          auctionId: auction.id,
          bidderId: winner.id,
          amount: 60_000,
          seq: 0,
        }),
      ).rejects.toThrow();

      await conn.db.insert(payments).values({
        auctionId: auction.id,
        winnerId: winner.id,
        amount: 60_000,
        provider: "fake",
        dueAt: new Date(Date.now() + 24 * 3600_000),
      });

      // UNIQUE(auction_id) on payments: at most one payment per auction (§6)
      await expect(
        conn.db.insert(payments).values({
          auctionId: auction.id,
          winnerId: winner.id,
          amount: 60_000,
          provider: "fake",
          dueAt: new Date(Date.now() + 24 * 3600_000),
        }),
      ).rejects.toThrow();

      // Invalid status violates payments_status_check (second auction: first
      // already has its single payment row).
      const [auction2] = await conn.db
        .insert(auctions)
        .values({
          sellerId: seller.id,
          title: "Second auction",
          description: "x",
          category: "other",
          photoUrl: "/uploads/x.webp",
          startingPrice: 50_000,
          minIncrement: 5_000,
          startsAt,
          durationSeconds: 300,
          closesAt: new Date(startsAt.getTime() + 300_000),
        })
        .returning();
      if (!auction2) throw new Error("second auction insert failed");

      await expect(
        conn.db.insert(payments).values({
          auctionId: auction2.id,
          winnerId: winner.id,
          amount: 60_000,
          status: "bogus",
          provider: "fake",
          dueAt: new Date(Date.now() + 24 * 3600_000),
        }),
      ).rejects.toThrow();

      await conn.db.insert(paymentEvents).values({
        provider: "stripe",
        eventId: "evt_test_1",
      });

      // PRIMARY KEY(provider, event_id): repeated webhook event is a no-op (§5.4)
      await expect(
        conn.db.insert(paymentEvents).values({
          provider: "stripe",
          eventId: "evt_test_1",
        }),
      ).rejects.toThrow();
    } finally {
      await conn.close();
    }
  });

  it("wires GET /api/health to real Postgres via buildApp", async () => {
    const env = parseEnv({
      NODE_ENV: "test",
      DATABASE_URL: connectionUri,
      APP_BASE_URL: "http://localhost:3000",
      PAYMENT_PROVIDER: "fake",
      EMAIL_PROVIDER: "console",
      PHOTO_STORAGE: "local",
      LOCAL_UPLOAD_DIR: "./uploads",
    });

    const dbConn = createDb(env.DATABASE_URL);
    const app = await buildApp({
      env,
      checkDb: dbConn.checkHealth,
      onClose: dbConn.close,
    });

    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ status: string; db: string }>().status).toBe("ok");
    expect(res.json<{ status: string; db: string }>().db).toBe("up");

    await app.close();
  });
});
