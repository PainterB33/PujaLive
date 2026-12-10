import { eq } from "drizzle-orm";
import { PAYMENT_WINDOW_MS } from "../../domain/bid.js";
import type { DbInstance } from "./client.js";
import { auctions, payments, users } from "./schema.js";

/** Transaction handle inside `db.transaction(...)` (drizzle node-postgres). */
export type DbTransaction = Parameters<Parameters<DbInstance["transaction"]>[0]>[0];

/** Subset of the locked auction row needed to close it (§5.1/§5.2). */
export interface ClosableAuction {
  id: string;
  status: string;
  bidCount: number;
  leaderId: string | null;
  winnerId: string | null;
  currentPrice: number | null;
}

export interface CloseResult {
  winnerId: string | null;
  /** Public alias for SSE payloads; never expose e-mail (RNF-010). */
  winnerAlias: string | null;
  /** True only on the call that performs the transition (publish `status` once). */
  finalized: boolean;
}

async function aliasForUser(tx: DbTransaction, userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const rows = await tx
    .select({ alias: users.alias })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return rows[0]?.alias ?? null;
}

/** Persist `status='live'` for a scheduled auction whose start already passed. */
export async function markAuctionLive(tx: DbTransaction, auctionId: string): Promise<void> {
  await tx.update(auctions).set({ status: "live" }).where(eq(auctions.id, auctionId));
}

/**
 * Idempotently close an auction (§5.2): status='ended', winner = leader
 * (null without bids) and a `pending` payment due at closes_at + 24 h
 * (RN-09). The caller must hold the row lock; a second call sees
 * status='ended' and reports `finalized: false` without writing.
 */
export async function closeAuction(
  tx: DbTransaction,
  auction: ClosableAuction,
  closesAt: Date,
  provider: string,
): Promise<CloseResult> {
  if (auction.status === "ended") {
    return {
      winnerId: auction.winnerId,
      winnerAlias: await aliasForUser(tx, auction.winnerId),
      finalized: false,
    };
  }
  const winnerId = auction.bidCount > 0 ? auction.leaderId : null;
  await tx.update(auctions).set({ status: "ended", winnerId }).where(eq(auctions.id, auction.id));
  if (winnerId !== null && auction.currentPrice !== null) {
    await tx
      .insert(payments)
      .values({
        auctionId: auction.id,
        winnerId,
        amount: auction.currentPrice,
        status: "pending",
        provider,
        dueAt: new Date(closesAt.getTime() + PAYMENT_WINDOW_MS),
      })
      // UNIQUE(auction_id): a repeated close never duplicates the payment (§6).
      .onConflictDoNothing();
  }
  return { winnerId, winnerAlias: await aliasForUser(tx, winnerId), finalized: true };
}
