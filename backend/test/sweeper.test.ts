import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import { StateSweeper } from "../src/application/sweeper.js";
import { PAYMENT_WINDOW_MS } from "../src/domain/bid.js";
import { FakeClock } from "../src/infrastructure/clock/fake-clock.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createSweepRepository } from "../src/infrastructure/db/sweeper-repository.js";
import { auctions, bids, payments, sessions, users } from "../src/infrastructure/db/schema.js";
import { CollectingEventPublisher } from "../src/infrastructure/sse/collecting-event-publisher.js";

const MINUTE = 60_000;

describe("StateSweeper (§5.2, RF-007, RN-09)", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let clock: FakeClock;
  let events: CollectingEventPublisher;
  let sweeper: StateSweeper;
  let seq = 0;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    await runMigrations(container.getConnectionUri());
    conn = createDb(container.getConnectionUri());
    clock = new FakeClock(Date.now());
    events = new CollectingEventPublisher();
    sweeper = new StateSweeper({
      sweeps: createSweepRepository(conn.db),
      clock,
      events,
      paymentProvider: "fake",
    });
  }, 60_000);

  afterAll(async () => {
    await conn?.close();
    await container?.stop();
  });

  async function makeUser(): Promise<string> {
    seq += 1;
    const alias = `sweep-user-${seq}`;
    const [user] = await conn.db
      .insert(users)
      .values({ name: alias, alias, email: `${alias}@example.com` })
      .returning({ id: users.id });
    if (!user) throw new Error("user insert failed");
    return user.id;
  }

  async function makeAuction(
    sellerId: string,
    overrides: Partial<typeof auctions.$inferInsert> = {},
  ): Promise<string> {
    const now = clock.now().getTime();
    const [row] = await conn.db
      .insert(auctions)
      .values({
        sellerId,
        title: "Sweep test auction",
        description: "x",
        category: "other",
        photoUrl: "/uploads/x.webp",
        startingPrice: 50_000,
        minIncrement: 5_000,
        startsAt: new Date(now - MINUTE),
        durationSeconds: 600,
        closesAt: new Date(now + 10 * MINUTE),
        status: "live",
        ...overrides,
      })
      .returning({ id: auctions.id });
    if (!row) throw new Error("auction insert failed");
    return row.id;
  }

  async function auctionRow(id: string) {
    const [row] = await conn.db.select().from(auctions).where(eq(auctions.id, id));
    if (!row) throw new Error("auction not found");
    return row;
  }

  it("materializes a scheduled auction to live when starts_at passed", async () => {
    const seller = await makeUser();
    const auctionId = await makeAuction(seller, {
      status: "scheduled",
      startsAt: new Date(clock.now().getTime() - MINUTE),
    });

    const report = await sweeper.sweepOnce();

    expect(report.wentLive).toBeGreaterThanOrEqual(1);
    expect((await auctionRow(auctionId)).status).toBe("live");
    expect(events.forAuction(auctionId).map((e) => e.data)).toContainEqual({ status: "live" });
  });

  it("closes a live auction past closes_at: winner + pending payment (RN-09)", async () => {
    const seller = await makeUser();
    const winner = await makeUser();
    const closesAt = new Date(clock.now().getTime() - MINUTE);
    const auctionId = await makeAuction(seller, {
      status: "live",
      closesAt,
      currentPrice: 60_000,
      bidCount: 2,
      leaderId: winner,
    });
    await conn.db.insert(bids).values([
      { auctionId, bidderId: winner, amount: 55_000, seq: 1 },
      { auctionId, bidderId: winner, amount: 60_000, seq: 2 },
    ]);

    const report = await sweeper.sweepOnce();

    expect(report.ended).toBeGreaterThanOrEqual(1);
    const auction = await auctionRow(auctionId);
    expect(auction.status).toBe("ended");
    expect(auction.winnerId).toBe(winner);

    const paymentRows = await conn.db
      .select()
      .from(payments)
      .where(eq(payments.auctionId, auctionId));
    expect(paymentRows).toHaveLength(1);
    expect(paymentRows[0]).toMatchObject({
      winnerId: winner,
      amount: 60_000,
      status: "pending",
      provider: "fake",
    });
    expect(paymentRows[0]?.dueAt.getTime()).toBe(closesAt.getTime() + PAYMENT_WINDOW_MS);

    const [winnerUser] = await conn.db
      .select({ alias: users.alias })
      .from(users)
      .where(eq(users.id, winner));
    expect(events.forAuction(auctionId).map((e) => e.data)).toContainEqual({
      status: "ended",
      winnerAlias: winnerUser?.alias,
    });
  });

  it("is idempotent: a second sweep changes nothing and emits no new events", async () => {
    const seller = await makeUser();
    const auctionId = await makeAuction(seller, {
      status: "live",
      closesAt: new Date(clock.now().getTime() - MINUTE),
    });

    await sweeper.sweepOnce();
    const eventsBefore = events.forAuction(auctionId).length;
    const report = await sweeper.sweepOnce();

    const auction = await auctionRow(auctionId);
    expect(auction.status).toBe("ended");
    expect(auction.winnerId).toBeNull();
    expect(report.ended).toBe(0);
    expect(events.forAuction(auctionId)).toHaveLength(eventsBefore);
    const paymentRows = await conn.db
      .select()
      .from(payments)
      .where(eq(payments.auctionId, auctionId));
    expect(paymentRows).toHaveLength(0);
  });

  it("closes a stored-scheduled auction already past closes_at (slept server)", async () => {
    const seller = await makeUser();
    const auctionId = await makeAuction(seller, {
      status: "scheduled",
      startsAt: new Date(clock.now().getTime() - 2 * MINUTE),
      closesAt: new Date(clock.now().getTime() - MINUTE),
    });

    await sweeper.sweepOnce();

    const auction = await auctionRow(auctionId);
    expect(auction.status).toBe("ended");
    expect(auction.winnerId).toBeNull();
  });

  it("expires pending payments past due_at and spares paid/early ones (RN-09)", async () => {
    const seller = await makeUser();
    const winner = await makeUser();
    const now = clock.now().getTime();

    const mkAuction = async (title: string) =>
      makeAuction(seller, {
        title,
        status: "ended",
        winnerId: winner,
        currentPrice: 60_000,
        bidCount: 1,
        leaderId: winner,
      });

    const expiredAuction = await mkAuction("expired payment");
    const pendingAuction = await mkAuction("pending payment");
    const paidAuction = await mkAuction("paid payment");

    await conn.db.insert(payments).values([
      {
        auctionId: expiredAuction,
        winnerId: winner,
        amount: 60_000,
        status: "pending",
        provider: "fake",
        dueAt: new Date(now - MINUTE),
      },
      {
        auctionId: pendingAuction,
        winnerId: winner,
        amount: 60_000,
        status: "pending",
        provider: "fake",
        dueAt: new Date(now + MINUTE),
      },
      {
        auctionId: paidAuction,
        winnerId: winner,
        amount: 60_000,
        status: "paid",
        provider: "fake",
        dueAt: new Date(now - MINUTE),
      },
    ]);

    const report = await sweeper.sweepOnce();

    expect(report.paymentsExpired).toBeGreaterThanOrEqual(1);
    const rows = await conn.db.select().from(payments);
    const byAuction = new Map(rows.map((r) => [r.auctionId, r.status]));
    expect(byAuction.get(expiredAuction)).toBe("expired");
    expect(byAuction.get(pendingAuction)).toBe("pending");
    expect(byAuction.get(paidAuction)).toBe("paid");
  });

  it("deletes expired sessions and keeps valid ones (§5.6)", async () => {
    const userId = await makeUser();
    const now = clock.now();
    await conn.db.insert(sessions).values([
      {
        userId,
        tokenHash: "expired-token-hash",
        expiresAt: new Date(now.getTime() - MINUTE),
      },
      {
        userId,
        tokenHash: "valid-token-hash",
        expiresAt: new Date(now.getTime() + MINUTE),
      },
    ]);

    const report = await sweeper.sweepOnce();

    expect(report.sessionsDeleted).toBeGreaterThanOrEqual(1);
    const rows = await conn.db.select().from(sessions);
    expect(rows.map((r) => r.tokenHash)).not.toContain("expired-token-hash");
    expect(rows.map((r) => r.tokenHash)).toContain("valid-token-hash");
  });

  it("runs an immediate pass on start() plus interval sweeps", async () => {
    const seller = await makeUser();
    const auctionId = await makeAuction(seller, {
      status: "scheduled",
      startsAt: new Date(clock.now().getTime() - MINUTE),
    });

    const stop = sweeper.start(50);
    try {
      // The boot pass is async; give it a moment to commit.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await auctionRow(auctionId)).status).toBe("live");
    } finally {
      stop();
    }
  });
});
