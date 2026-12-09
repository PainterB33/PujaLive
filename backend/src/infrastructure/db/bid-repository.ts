import { eq, sql } from "drizzle-orm";
import type { AuctionTx, BidRepository, LockedAuction } from "../../application/bids.js";
import { UseCaseError } from "../../application/errors.js";
import { PAYMENT_WINDOW_MS } from "../../domain/bid.js";
import { ERROR_CODES } from "../../domain/errors.js";
import type { DbInstance } from "./client.js";
import { auctions, bids, payments } from "./schema.js";

/** §5.1 step 1: short lock timeout so bids fail fast instead of queueing. */
const LOCK_TIMEOUT = "3s";

/** Postgres error codes we translate into controlled rejections (§5.1). */
const PG_LOCK_NOT_AVAILABLE = "55P03";
const PG_UNIQUE_VIOLATION = "23505";

function pgErrorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function toLockedAuction(row: typeof auctions.$inferSelect): LockedAuction {
  return {
    id: row.id,
    sellerId: row.sellerId,
    status: row.status as LockedAuction["status"],
    startsAt: row.startsAt.getTime(),
    closesAt: row.closesAt.getTime(),
    startingPrice: row.startingPrice,
    minIncrement: row.minIncrement,
    currentPrice: row.currentPrice,
    bidCount: row.bidCount,
    leaderId: row.leaderId,
    winnerId: row.winnerId,
  };
}

/**
 * Postgres adapter for the PlaceBid critical section (§5.1).
 * `withLockedAuction` opens a transaction, sets a short lock_timeout, locks
 * the auction row FOR UPDATE (serializing bids per RN-05) and hands the use
 * case an AuctionTx handle. Committing happens when the callback returns;
 * throwing rolls everything back.
 */
export function createBidRepository(db: DbInstance): BidRepository {
  return {
    async withLockedAuction(auctionId, fn) {
      try {
        return await db.transaction(async (tx) => {
          // SET does not accept bind parameters; the value is a fixed literal.
          await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));

          const rows = await tx
            .select()
            .from(auctions)
            .where(eq(auctions.id, auctionId))
            .for("update")
            .limit(1);
          const row = rows[0];
          if (!row) {
            throw new UseCaseError(ERROR_CODES.NOT_FOUND, 404);
          }
          const auction = toLockedAuction(row);

          const handle: AuctionTx = {
            auction,

            async markLive() {
              await tx.update(auctions).set({ status: "live" }).where(eq(auctions.id, auctionId));
            },

            async finalizeEnded(provider) {
              // Idempotent (§5.2): the row is locked, so a second finalizer
              // sees status='ended' and only reports the stored winner.
              if (row.status === "ended") {
                return { winnerId: row.winnerId, finalized: false };
              }
              const winnerId = auction.bidCount > 0 ? auction.leaderId : null;
              await tx
                .update(auctions)
                .set({ status: "ended", winnerId })
                .where(eq(auctions.id, auctionId));
              if (winnerId !== null && auction.currentPrice !== null) {
                await tx
                  .insert(payments)
                  .values({
                    auctionId,
                    winnerId,
                    amount: auction.currentPrice,
                    status: "pending",
                    provider,
                    dueAt: new Date(row.closesAt.getTime() + PAYMENT_WINDOW_MS),
                  })
                  // UNIQUE(auction_id): a repeated finalize never duplicates (§6).
                  .onConflictDoNothing();
              }
              return { winnerId, finalized: true };
            },

            async insertBid({ bidderId, amount, seq }) {
              const inserted = await tx
                .insert(bids)
                .values({ auctionId, bidderId, amount, seq })
                .returning({ id: bids.id });
              const bid = inserted[0];
              if (!bid) throw new Error("bid insert returned no row");
              return bid;
            },

            async applyAcceptedBid({ bidderId, newPrice, newClosesAt }) {
              await tx
                .update(auctions)
                .set({
                  status: "live",
                  currentPrice: newPrice,
                  leaderId: bidderId,
                  closesAt: newClosesAt,
                  bidCount: auction.bidCount + 1,
                })
                .where(eq(auctions.id, auctionId));
            },
          };

          return fn(handle);
        });
      } catch (error) {
        const code = pgErrorCode(error);
        if (code === PG_LOCK_NOT_AVAILABLE || code === PG_UNIQUE_VIOLATION) {
          // §5.1 safety net: never surface a 500 for a lost race or a
          // constraint conflict; the client gets a controlled rejection.
          throw new UseCaseError(ERROR_CODES.AUCTION_BUSY, 409);
        }
        throw error;
      }
    },
  };
}
