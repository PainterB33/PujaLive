import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { asc, eq } from "drizzle-orm";
import type { PhotoStorage } from "../src/application/ports.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { auctions, bids, payments, users } from "../src/infrastructure/db/schema.js";
import { runSeed } from "../scripts/seed.js";

describe("seed demo data (RF-009)", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let storeCalls = 0;

  const photoStorage: PhotoStorage = {
    store: () => {
      storeCalls += 1;
      return Promise.resolve(`/uploads/seed-${storeCalls}.webp`);
    },
    ownsUrl: () => true,
  };

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    await runMigrations(container.getConnectionUri());
    conn = createDb(container.getConnectionUri());
  }, 60_000);

  afterAll(async () => {
    await conn?.close();
    await container?.stop();
  });

  it("creates demo accounts and at least 20 auctions idempotently", async () => {
    const seedNow = new Date();
    const first = await runSeed({
      db: conn.db,
      photoStorage,
      now: seedNow,
      paymentProvider: "fake",
    });

    expect(first.usersCreated).toBe(8);
    expect(first.auctionsCreated).toBeGreaterThanOrEqual(20);
    expect(first.photosStored).toBe(8);
    expect(storeCalls).toBe(8);

    const demoUsers = await conn.db
      .select()
      .from(users)
      .where(eq(users.isDemo, true))
      .orderBy(asc(users.createdAt));
    expect(demoUsers).toHaveLength(8);
    expect(demoUsers[0]?.email).toBe("demo@pujalive.local");
    expect(demoUsers.every((user) => user.passwordHash === null)).toBe(true);

    const auctionRows = await conn.db.select().from(auctions).where(eq(auctions.isDemo, true));
    expect(auctionRows).toHaveLength(first.auctionsCreated);
    expect(auctionRows.every((auction) => auction.photoUrl.startsWith("/uploads/seed-"))).toBe(
      true,
    );

    const statuses = new Set(auctionRows.map((auction) => auction.status));
    expect(statuses).toEqual(new Set(["scheduled", "live", "ended", "cancelled"]));

    const nowMs = Date.now();
    expect(
      auctionRows.some(
        (auction) => auction.status === "scheduled" && auction.startsAt.getTime() > nowMs,
      ),
    ).toBe(true);
    expect(
      auctionRows.some(
        (auction) => auction.status === "live" && auction.closesAt.getTime() > nowMs,
      ),
    ).toBe(true);
    expect(
      auctionRows.some(
        (auction) => auction.status === "ended" && auction.closesAt.getTime() < nowMs,
      ),
    ).toBe(true);

    expect(
      auctionRows
        .filter((auction) => auction.bidCount > 0)
        .every((auction) => auction.currentPrice !== null && auction.leaderId !== null),
    ).toBe(true);

    const bidRows = await conn.db.select().from(bids);
    expect(bidRows).toHaveLength(auctionRows.reduce((sum, auction) => sum + auction.bidCount, 0));

    const paymentRows = await conn.db.select().from(payments);
    const auctionsWithWinner = auctionRows.filter(
      (auction) => auction.status === "ended" && auction.winnerId !== null,
    );
    expect(paymentRows).toHaveLength(auctionsWithWinner.length);
    expect(
      paymentRows.every((payment) => ["pending", "paid", "expired"].includes(payment.status)),
    ).toBe(true);

    const second = await runSeed({ db: conn.db, photoStorage, paymentProvider: "fake" });
    expect(second.usersCreated).toBe(0);
    expect(second.auctionsCreated).toBe(0);
    expect(second.bidsInserted).toBe(0);
    expect(second.paymentsInserted).toBe(0);
    expect(second.photosStored).toBe(0);
    expect(storeCalls).toBe(8);

    const auctionRowsAfter = await conn.db.select().from(auctions).where(eq(auctions.isDemo, true));
    expect(auctionRowsAfter).toHaveLength(auctionRows.length);
  });
});
