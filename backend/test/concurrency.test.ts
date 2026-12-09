import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { asc, eq } from "drizzle-orm";
import { BidService } from "../src/application/bids.js";
import { UseCaseError } from "../src/application/errors.js";
import { PAYMENT_WINDOW_MS } from "../src/domain/bid.js";
import { ERROR_CODES } from "../src/domain/errors.js";
import { FakeClock } from "../src/infrastructure/clock/fake-clock.js";
import { createBidRepository } from "../src/infrastructure/db/bid-repository.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { auctions, bids, payments, users } from "../src/infrastructure/db/schema.js";
import { CollectingEventPublisher } from "../src/infrastructure/sse/collecting-event-publisher.js";

/**
 * RNF-006 (§9): 50 simultaneous bids × CONCURRENCY_REPS repetitions on the
 * same auction, with deliberately repeated amounts. Invariants per rep:
 * accepted ⇒ row in bids; seq contiguous from 1; prices strictly increasing;
 * bid_count = rows = accepted; current_price = last accepted; after closing
 * exactly one winner (last bidder) and exactly one payment.
 *
 * CONCURRENCY_REPS lowers the repetitions in CI (default 100, per the guide).
 */
const REPS = Math.max(1, Number(process.env.CONCURRENCY_REPS ?? 100));
const BIDDER_COUNT = 50;
const STARTING_PRICE = 50_000;
const MIN_INCREMENT = 1_000;
const DISTINCT_AMOUNTS = 25; // forces repeated amounts across bidders

interface RepResult {
  rep: number;
  accepted: number;
  rejected: number;
  winnerMatchesLastBidder: boolean;
  payments: number;
  invariantsOk: boolean;
}

async function expectBidTooLate(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(UseCaseError);
    expect((err as UseCaseError).code).toBe(ERROR_CODES.BID_TOO_LATE);
    return;
  }
  expect.unreachable("expected BID_TOO_LATE");
}

describe("RNF-006 concurrency: 50 simultaneous bids", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let clock: FakeClock;
  let events: CollectingEventPublisher;
  let bidService: BidService;
  let sellerId: string;
  let bidderIds: string[] = [];
  const repResults: RepResult[] = [];

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    await runMigrations(container.getConnectionUri());
    conn = createDb(container.getConnectionUri());
    clock = new FakeClock(Date.now());
    events = new CollectingEventPublisher();
    bidService = new BidService({
      bids: createBidRepository(conn.db),
      clock,
      events,
      paymentProvider: "fake",
    });

    const makeUser = async (alias: string) => {
      const [user] = await conn.db
        .insert(users)
        .values({ name: alias, alias, email: `${alias}@example.com` })
        .returning({ id: users.id });
      if (!user) throw new Error("user insert failed");
      return user.id;
    };

    sellerId = await makeUser("conc-seller");
    bidderIds = await Promise.all(
      Array.from({ length: BIDDER_COUNT }, (_, i) => makeUser(`conc-bidder-${i}`)),
    );
  }, 120_000);

  afterAll(async () => {
    // Evidence for docs/evidence (RNF-006, §9).
    const evidenceDir = path.resolve(import.meta.dirname, "../../docs/evidence");
    mkdirSync(evidenceDir, { recursive: true });
    const totals = repResults.reduce(
      (acc, r) => ({
        accepted: acc.accepted + r.accepted,
        rejected: acc.rejected + r.rejected,
        winnersOk: acc.winnersOk + (r.winnerMatchesLastBidder ? 1 : 0),
        paymentsOk: acc.paymentsOk + (r.payments === 1 ? 1 : 0),
        invariantsOk: acc.invariantsOk + (r.invariantsOk ? 1 : 0),
      }),
      { accepted: 0, rejected: 0, winnersOk: 0, paymentsOk: 0, invariantsOk: 0 },
    );
    const report = {
      test: "RNF-006",
      generatedAt: new Date().toISOString(),
      concurrency: { bidders: BIDDER_COUNT, repetitions: REPS },
      totals: { ...totals, repetitions: repResults.length },
      allInvariantsHeld: repResults.every((r) => r.invariantsOk),
      reps: repResults,
    };
    writeFileSync(
      path.join(evidenceDir, "f2-rnf006-concurrency.json"),
      JSON.stringify(report, null, 2),
    );

    await conn?.close();
    await container?.stop();
  });

  it(
    `holds every invariant across ${REPS} repetitions of 50 simultaneous bids`,
    { timeout: 900_000 },
    async () => {
      for (let rep = 0; rep < REPS; rep++) {
        const now = clock.now().getTime();
        const closesAt = new Date(now + 120_000);
        const [auction] = await conn.db
          .insert(auctions)
          .values({
            sellerId,
            title: `Concurrency rep ${rep}`,
            description: "x",
            category: "other",
            photoUrl: "/uploads/x.webp",
            startingPrice: STARTING_PRICE,
            minIncrement: MIN_INCREMENT,
            startsAt: new Date(now - 60_000),
            durationSeconds: 600,
            closesAt,
            status: "live",
          })
          .returning({ id: auctions.id });
        if (!auction) throw new Error("auction insert failed");
        const auctionId = auction.id;

        // Deliberately repeated amounts: bidder i bids one of
        // DISTINCT_AMOUNTS distinct values, so collisions are guaranteed.
        const attempts = bidderIds.map((bidderId, i) => {
          const amount = STARTING_PRICE + MIN_INCREMENT * ((i % DISTINCT_AMOUNTS) + 1);
          return bidService
            .placeBid(bidderId, auctionId, amount)
            .then(() => ({ bidderId, accepted: true as const }))
            .catch((err: unknown) => ({
              bidderId,
              accepted: false as const,
              code: err instanceof UseCaseError ? err.code : "UNKNOWN",
            }));
        });
        const results = await Promise.all(attempts);
        const acceptedCount = results.filter((r) => r.accepted).length;

        // Invariants on the persisted bids.
        const bidRows = await conn.db
          .select()
          .from(bids)
          .where(eq(bids.auctionId, auctionId))
          .orderBy(asc(bids.seq));
        const seqsOk = bidRows.every((row, idx) => row.seq === idx + 1);
        const pricesOk = bidRows.every(
          (row, idx) => idx === 0 || row.amount > (bidRows[idx - 1]?.amount ?? 0),
        );

        const auctionRow = (
          await conn.db.select().from(auctions).where(eq(auctions.id, auctionId))
        )[0];
        if (!auctionRow) throw new Error("auction missing");
        const lastBidder = bidRows[bidRows.length - 1]?.bidderId ?? null;

        // Close the auction: one more bid must be rejected BID_TOO_LATE and
        // finalize it (winner = last accepted bidder, one pending payment).
        clock.set(closesAt.getTime() + 1);
        await expectBidTooLate(
          bidService.placeBid(bidderIds[0] ?? "", auctionId, STARTING_PRICE + 1_000_000),
        );

        const closed = (await conn.db.select().from(auctions).where(eq(auctions.id, auctionId)))[0];
        if (!closed) throw new Error("auction missing after close");
        const paymentRows = await conn.db
          .select()
          .from(payments)
          .where(eq(payments.auctionId, auctionId));

        const invariantsOk =
          bidRows.length === acceptedCount &&
          seqsOk &&
          pricesOk &&
          auctionRow.bidCount === acceptedCount &&
          auctionRow.currentPrice === (bidRows[bidRows.length - 1]?.amount ?? null) &&
          closed.status === "ended" &&
          closed.winnerId === lastBidder &&
          paymentRows.length === 1 &&
          paymentRows[0]?.amount === auctionRow.currentPrice &&
          paymentRows[0]?.status === "pending" &&
          paymentRows[0]?.dueAt.getTime() === closesAt.getTime() + PAYMENT_WINDOW_MS;

        repResults.push({
          rep,
          accepted: acceptedCount,
          rejected: results.length - acceptedCount,
          winnerMatchesLastBidder: closed.winnerId === lastBidder,
          payments: paymentRows.length,
          invariantsOk,
        });

        // Restore the clock for the next rep.
        clock.set(now);
      }

      expect(repResults).toHaveLength(REPS);
      expect(repResults.every((r) => r.invariantsOk)).toBe(true);
    },
  );

  it("rejects a late bid with the sweeper stopped and finalizes correctly (§9)", async () => {
    const now = clock.now().getTime();
    const closesAt = new Date(now - 1_000); // already in the past
    const [auction] = await conn.db
      .insert(auctions)
      .values({
        sellerId,
        title: "Late close test",
        description: "x",
        category: "other",
        photoUrl: "/uploads/x.webp",
        startingPrice: STARTING_PRICE,
        minIncrement: MIN_INCREMENT,
        startsAt: new Date(now - 120_000),
        durationSeconds: 600,
        closesAt,
        status: "live",
        currentPrice: 60_000,
        bidCount: 1,
        leaderId: bidderIds[0] ?? null,
      })
      .returning({ id: auctions.id });
    if (!auction) throw new Error("auction insert failed");
    const auctionId = auction.id;
    await conn.db.insert(bids).values({
      auctionId,
      bidderId: bidderIds[0] ?? "",
      amount: 60_000,
      seq: 1,
    });

    // No sweeper is running in this suite: the bid path itself must finalize.
    await expectBidTooLate(bidService.placeBid(bidderIds[1] ?? "", auctionId, 70_000));

    const closed = (await conn.db.select().from(auctions).where(eq(auctions.id, auctionId)))[0];
    expect(closed?.status).toBe("ended");
    expect(closed?.winnerId).toBe(bidderIds[0]);

    const paymentRows = await conn.db
      .select()
      .from(payments)
      .where(eq(payments.auctionId, auctionId));
    expect(paymentRows).toHaveLength(1);
    expect(paymentRows[0]?.status).toBe("pending");
    expect(paymentRows[0]?.dueAt.getTime()).toBe(closesAt.getTime() + PAYMENT_WINDOW_MS);
  });
});
