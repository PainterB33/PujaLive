import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import { BidService } from "../src/application/bids.js";
import { UseCaseError } from "../src/application/errors.js";
import { BID_TIME_EXTENSION_MS, PAYMENT_WINDOW_MS } from "../src/domain/bid.js";
import { ERROR_CODES } from "../src/domain/errors.js";
import { FakeClock } from "../src/infrastructure/clock/fake-clock.js";
import { createBidRepository } from "../src/infrastructure/db/bid-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { auctions, bids, payments, users } from "../src/infrastructure/db/schema.js";
import { CollectingEventPublisher } from "../src/infrastructure/sse/collecting-event-publisher.js";

const MINUTE = 60_000;

describe("PlaceBid use case (§5.1, RN-02..RN-07, RN-10)", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let clock: FakeClock;
  let events: CollectingEventPublisher;
  let bidsService: BidService;
  let seq = 0;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    await runMigrations(container.getConnectionUri());
    conn = createDb(container.getConnectionUri());
    clock = new FakeClock(Date.now());
    events = new CollectingEventPublisher();
    bidsService = new BidService({
      bids: createBidRepository(conn.db),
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
    const alias = `bid-user-${seq}`;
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
        title: "Bid test auction",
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

  async function expectUseCaseError(promise: Promise<unknown>, code: string) {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(UseCaseError);
      expect((err as UseCaseError).code).toBe(code);
      return;
    }
    expect.unreachable("expected a UseCaseError to be thrown");
  }

  it("accepts a valid first bid, persists it and publishes the event", async () => {
    const seller = await makeUser();
    const bidder = await makeUser();
    const auctionId = await makeAuction(seller);

    const accepted = await bidsService.placeBid(bidder, auctionId, 50_000);

    expect(accepted.seq).toBe(1);
    expect(accepted.currentPrice).toBe(50_000);

    const auction = await auctionRow(auctionId);
    expect(auction.currentPrice).toBe(50_000);
    expect(auction.leaderId).toBe(bidder);
    expect(auction.bidCount).toBe(1);

    const bidRows = await conn.db.select().from(bids).where(eq(bids.auctionId, auctionId));
    expect(bidRows).toHaveLength(1);
    expect(bidRows[0]?.seq).toBe(1);
    expect(bidRows[0]?.amount).toBe(50_000);

    const published = events.forAuction(auctionId);
    expect(published.map((e) => e.type)).toEqual(["bid"]);
    const [bidderUser] = await conn.db
      .select({ alias: users.alias })
      .from(users)
      .where(eq(users.id, bidder));
    expect(published[0]?.data).toMatchObject({
      bidderAlias: bidderUser?.alias,
      amount: 50_000,
      seq: 1,
    });
    expect(published[0]?.data).not.toHaveProperty("bidderId");
  });

  it("rejects a second bid below current + increment, then accepts the minimum", async () => {
    const seller = await makeUser();
    const bidder = await makeUser();
    const auctionId = await makeAuction(seller);

    await bidsService.placeBid(bidder, auctionId, 50_000);
    await expectUseCaseError(
      bidsService.placeBid(bidder, auctionId, 54_999),
      ERROR_CODES.BID_TOO_LOW,
    );

    const accepted = await bidsService.placeBid(bidder, auctionId, 55_000);
    expect(accepted.seq).toBe(2);

    const auction = await auctionRow(auctionId);
    expect(auction.bidCount).toBe(2);
    expect(auction.currentPrice).toBe(55_000);
  });

  it("rejects the seller bidding on their own auction (RN-02)", async () => {
    const seller = await makeUser();
    const auctionId = await makeAuction(seller);
    await expectUseCaseError(bidsService.placeBid(seller, auctionId, 50_000), ERROR_CODES.BID_SELF);
    expect((await auctionRow(auctionId)).bidCount).toBe(0);
  });

  it("rejects bids on a scheduled auction (RN-04)", async () => {
    const seller = await makeUser();
    const bidder = await makeUser();
    const auctionId = await makeAuction(seller, {
      status: "scheduled",
      startsAt: new Date(clock.now().getTime() + MINUTE),
    });
    await expectUseCaseError(
      bidsService.placeBid(bidder, auctionId, 50_000),
      ERROR_CODES.AUCTION_NOT_LIVE,
    );
  });

  it("materializes a scheduled auction to live when its start passed (§5.1)", async () => {
    const seller = await makeUser();
    const bidder = await makeUser();
    const auctionId = await makeAuction(seller, {
      status: "scheduled",
      startsAt: new Date(clock.now().getTime() - MINUTE),
    });

    await bidsService.placeBid(bidder, auctionId, 50_000);

    const auction = await auctionRow(auctionId);
    expect(auction.status).toBe("live");
    expect(auction.currentPrice).toBe(50_000);

    const types = events.forAuction(auctionId).map((e) => e.type);
    expect(types).toEqual(["status", "bid"]);
  });

  it("extends closes_at when a bid lands inside the last 30 s (RN-06)", async () => {
    const seller = await makeUser();
    const bidder = await makeUser();
    const now = clock.now().getTime();
    const auctionId = await makeAuction(seller, {
      closesAt: new Date(now + 10_000),
    });

    const accepted = await bidsService.placeBid(bidder, auctionId, 50_000);

    const auction = await auctionRow(auctionId);
    expect(auction.closesAt.getTime()).toBe(now + BID_TIME_EXTENSION_MS);
    expect(accepted.closesAt).toBe(auction.closesAt.toISOString());
  });

  it("rejects BID_TOO_LATE and finalizes with winner + pending payment (§5.1, RN-09)", async () => {
    const seller = await makeUser();
    const bidder = await makeUser();
    const auctionId = await makeAuction(seller, {
      closesAt: new Date(clock.now().getTime() + 5_000),
    });

    await bidsService.placeBid(bidder, auctionId, 50_000);
    // The bid at T+5s-to-close extended closes_at to T+30s (RN-06); move past it.
    clock.advance(40_000);

    await expectUseCaseError(
      bidsService.placeBid(await makeUser(), auctionId, 60_000),
      ERROR_CODES.BID_TOO_LATE,
    );

    const auction = await auctionRow(auctionId);
    expect(auction.status).toBe("ended");
    expect(auction.winnerId).toBe(bidder);

    const paymentRows = await conn.db
      .select()
      .from(payments)
      .where(eq(payments.auctionId, auctionId));
    expect(paymentRows).toHaveLength(1);
    expect(paymentRows[0]).toMatchObject({
      winnerId: bidder,
      amount: 50_000,
      status: "pending",
      provider: "fake",
    });
    expect(paymentRows[0]?.dueAt.getTime()).toBe(auction.closesAt.getTime() + PAYMENT_WINDOW_MS);

    // A repeated late bid stays rejected and does not duplicate the payment.
    await expectUseCaseError(
      bidsService.placeBid(await makeUser(), auctionId, 60_000),
      ERROR_CODES.BID_TOO_LATE,
    );
    const after = await conn.db.select().from(payments).where(eq(payments.auctionId, auctionId));
    expect(after).toHaveLength(1);

    const types = events.forAuction(auctionId).map((e) => e.type);
    expect(types).toEqual(["bid", "status"]);
  });

  it("finalizes an ended auction without bids: ended, no winner, no payment", async () => {
    const seller = await makeUser();
    const auctionId = await makeAuction(seller, {
      status: "live",
      closesAt: new Date(clock.now().getTime() - MINUTE),
    });

    await expectUseCaseError(
      bidsService.placeBid(await makeUser(), auctionId, 50_000),
      ERROR_CODES.BID_TOO_LATE,
    );

    const auction = await auctionRow(auctionId);
    expect(auction.status).toBe("ended");
    expect(auction.winnerId).toBeNull();
    const paymentRows = await conn.db
      .select()
      .from(payments)
      .where(eq(payments.auctionId, auctionId));
    expect(paymentRows).toHaveLength(0);
  });

  it("returns NOT_FOUND for an unknown auction", async () => {
    await expectUseCaseError(
      bidsService.placeBid(await makeUser(), crypto.randomUUID(), 50_000),
      ERROR_CODES.NOT_FOUND,
    );
  });

  describe("bid records (RNF-015)", () => {
    function fakeLogger() {
      const entries: { level: string; fields: Record<string, unknown>; message: string }[] = [];
      return {
        entries,
        logger: {
          info: (fields: Record<string, unknown>, message: string) =>
            entries.push({ level: "info", fields, message }),
          warn: (fields: Record<string, unknown>, message: string) =>
            entries.push({ level: "warn", fields, message }),
          error: (fields: Record<string, unknown>, message: string) =>
            entries.push({ level: "error", fields, message }),
        },
      };
    }

    function loggedService(logger: ReturnType<typeof fakeLogger>["logger"]) {
      return new BidService({
        bids: createBidRepository(conn.db),
        clock,
        events: new CollectingEventPublisher(),
        paymentProvider: "fake",
        logger,
      });
    }

    it("logs bid.accepted with ids and no sensitive fields", async () => {
      const { logger, entries } = fakeLogger();
      const service = loggedService(logger);
      const seller = await makeUser();
      const bidder = await makeUser();
      const auctionId = await makeAuction(seller);

      const accepted = await service.placeBid(bidder, auctionId, 50_000);

      const record = entries.find((e) => e.fields.event === "bid.accepted");
      expect(record?.level).toBe("info");
      expect(record?.fields).toMatchObject({
        auctionId,
        bidderId: bidder,
        bidId: accepted.bidId,
        seq: 1,
        amount: 50_000,
      });
      // RNF-015: ids, result and reason only — never secrets or personal data.
      for (const key of Object.keys(record?.fields ?? {})) {
        expect(["password", "token", "cookie", "email", "authorization"]).not.toContain(key);
      }
    });

    it("logs bid.rejected with the reason code for domain rejections", async () => {
      const { logger, entries } = fakeLogger();
      const service = loggedService(logger);
      const seller = await makeUser();
      const auctionId = await makeAuction(seller);

      await expectUseCaseError(service.placeBid(seller, auctionId, 50_000), ERROR_CODES.BID_SELF);

      const record = entries.find((e) => e.fields.event === "bid.rejected");
      expect(record?.level).toBe("warn");
      expect(record?.fields).toMatchObject({
        auctionId,
        bidderId: seller,
        amount: 50_000,
        code: ERROR_CODES.BID_SELF,
      });
    });

    it("logs bid.rejected for hard failures like NOT_FOUND", async () => {
      const { logger, entries } = fakeLogger();
      const service = loggedService(logger);
      const bidder = await makeUser();

      await expectUseCaseError(
        service.placeBid(bidder, crypto.randomUUID(), 50_000),
        ERROR_CODES.NOT_FOUND,
      );

      const record = entries.find((e) => e.fields.event === "bid.rejected");
      expect(record?.fields).toMatchObject({
        bidderId: bidder,
        code: ERROR_CODES.NOT_FOUND,
      });
    });
  });
});
