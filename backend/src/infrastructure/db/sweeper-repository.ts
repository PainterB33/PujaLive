import { and, eq, inArray, lte, or } from "drizzle-orm";
import type { SweepRepository, SweepTransition } from "../../application/sweeper.js";
import { effectiveStatus, type AuctionStatus } from "../../domain/auction.js";
import type { DbInstance } from "./client.js";
import { closeAuction, markAuctionLive } from "./auction-transitions.js";
import { auctions, payments, sessions } from "./schema.js";

/** Bound each pass so a huge backlog drains over several sweeps. */
const BATCH_LIMIT = 500;

const NONE: SweepTransition = {
  outcome: "none",
  winnerId: null,
  winnerAlias: null,
  finalized: false,
};
const SKIPPED: SweepTransition = {
  outcome: "skipped",
  winnerId: null,
  winnerAlias: null,
  finalized: false,
};

/**
 * Postgres adapter for the §5.2 sweeper. Candidates are selected without a
 * lock, then each auction transitions in its own transaction with
 * `FOR UPDATE SKIP LOCKED` and re-verification (idempotent).
 */
export function createSweepRepository(db: DbInstance): SweepRepository {
  return {
    async listPendingAuctionIds(now) {
      const rows = await db
        .select({ id: auctions.id })
        .from(auctions)
        .where(
          and(
            inArray(auctions.status, ["scheduled", "live"]),
            or(
              // scheduled whose start already passed → materialize live
              and(eq(auctions.status, "scheduled"), lte(auctions.startsAt, now)),
              // any open auction past closes_at → finalize (RF-007)
              lte(auctions.closesAt, now),
            ),
          ),
        )
        .orderBy(auctions.closesAt)
        .limit(BATCH_LIMIT);
      return rows.map((row) => row.id);
    },

    async transitionAuction(auctionId, now, provider): Promise<SweepTransition> {
      return db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(auctions)
          .where(eq(auctions.id, auctionId))
          .for("update", { skipLocked: true })
          .limit(1);
        const row = rows[0];
        if (!row) return SKIPPED;

        const status = effectiveStatus(
          {
            status: row.status as AuctionStatus,
            startsAt: row.startsAt.getTime(),
            closesAt: row.closesAt.getTime(),
          },
          now.getTime(),
        );

        if (status === "ended") {
          const { winnerId, winnerAlias, finalized } = await closeAuction(
            tx,
            row,
            row.closesAt,
            provider,
          );
          return { outcome: "ended", winnerId, winnerAlias, finalized };
        }
        if (status === "live" && row.status === "scheduled") {
          await markAuctionLive(tx, auctionId);
          return { outcome: "live", winnerId: null, winnerAlias: null, finalized: false };
        }
        return NONE;
      });
    },

    async expirePayments(now) {
      const rows = await db
        .update(payments)
        .set({ status: "expired", updatedAt: now })
        .where(and(eq(payments.status, "pending"), lte(payments.dueAt, now)))
        .returning({ id: payments.id });
      return rows.length;
    },

    async deleteExpiredSessions(now) {
      const rows = await db
        .delete(sessions)
        .where(lte(sessions.expiresAt, now))
        .returning({ id: sessions.id });
      return rows.length;
    },
  };
}
