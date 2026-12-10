import { effectiveStatus, type AuctionStatus } from "../domain/auction.js";
import { placeBid, type BiddableAuction } from "../domain/bid.js";
import { ERROR_CODES, type ErrorCode } from "../domain/errors.js";
import { UseCaseError } from "./errors.js";
import type { AppLogger, AuctionEvent, Clock, EventPublisher } from "./ports.js";

/**
 * PlaceBid use case (§5.1, RN-02..RN-07, RN-10; RF-006, RNF-006, RNF-015).
 *
 * The whole critical section runs in one transaction with the auction row
 * locked FOR UPDATE, which serializes concurrent bids exactly in RN-05 order:
 *
 *   1. lock_timeout corto + SELECT … FOR UPDATE   (repository)
 *   2. now = clock.now(); effective status:
 *      - debía haber cerrado → finalizar (ganador + pago pending) y COMMIT,
 *        respondiendo BID_TOO_LATE (la finalización no se revierte)
 *      - debía haber empezado → materializar a `live`
 *   3. placeBid() del dominio puro decide accepted/rejected
 *   4. accepted → INSERT bid (seq = bid_count + 1) + UPDATE auction
 *   5. COMMIT; los eventos se publican DESPUÉS del commit, nunca dentro
 */

/** Auction row as seen inside the locked transaction. */
export interface LockedAuction extends BiddableAuction {
  id: string;
  bidCount: number;
  leaderId: string | null;
  winnerId: string | null;
}

/** Handle the repository gives the use case inside the locked transaction. */
export interface AuctionTx {
  readonly auction: LockedAuction;
  /** Persist `status='live'` for a scheduled auction whose start already passed. */
  markLive(): Promise<void>;
  /**
   * Idempotently close the auction: status='ended', winner = leader (null
   * without bids) and a `pending` payment due at closes_at + 24 h (RN-09).
   * `finalized` is true only on the call that performs the transition, so
   * callers publish the `status` event exactly once (§5.2).
   */
  finalizeEnded(
    provider: string,
  ): Promise<{ winnerId: string | null; winnerAlias: string | null; finalized: boolean }>;
  /** Insert the accepted bid row; `seq` is contiguous from 1 (RN-07). */
  insertBid(input: {
    bidderId: string;
    amount: number;
    seq: number;
  }): Promise<{ id: string; bidderAlias: string; acceptedAt: Date }>;
  /** Persist the accepted bid outcome on the auction row. */
  applyAcceptedBid(input: { bidderId: string; newPrice: number; newClosesAt: Date }): Promise<void>;
}

/**
 * Bid persistence port. `withLockedAuction` must run `fn` in a single
 * transaction holding `SELECT … FOR UPDATE` on the auction row; returning
 * commits, throwing rolls back.
 */
export interface BidRepository {
  withLockedAuction<T>(auctionId: string, fn: (tx: AuctionTx) => Promise<T>): Promise<T>;
}

export interface AcceptedBid {
  bidId: string;
  auctionId: string;
  bidderId: string;
  amount: number;
  seq: number;
  /** Price after this bid (equals `amount`). */
  currentPrice: number;
  closesAt: string;
}

type TxOutcome =
  | {
      kind: "accepted";
      bidId: string;
      seq: number;
      newPrice: number;
      newClosesAt: number;
    }
  | { kind: "rejected"; code: ErrorCode; params?: Record<string, number> };

export interface BidServiceDeps {
  bids: BidRepository;
  clock: Clock;
  events: EventPublisher;
  /** Provider recorded on payments created at closing (e.g. env.PAYMENT_PROVIDER). */
  paymentProvider: string;
  /** RNF-015: every bid attempt leaves a record with ids, result and code. */
  logger?: AppLogger;
}

export class BidService {
  constructor(private readonly deps: BidServiceDeps) {}

  async placeBid(bidderId: string, auctionId: string, amount: number): Promise<AcceptedBid> {
    // Events collected inside the transaction, published only after commit.
    const pendingEvents: AuctionEvent[] = [];

    let outcome: TxOutcome;
    try {
      outcome = await this.deps.bids.withLockedAuction(auctionId, async (tx) => {
        const now = this.deps.clock.now();
        const nowMs = now.getTime();
        const auction = tx.auction;
        const status: AuctionStatus = effectiveStatus(auction, nowMs);

        // §5.1 step 3: already closed → finalize (commits) and reject late bids.
        if (status === "ended") {
          const { winnerAlias, finalized } = await tx.finalizeEnded(this.deps.paymentProvider);
          if (finalized) {
            pendingEvents.push({
              type: "status",
              auctionId,
              data: { status: "ended", winnerAlias },
            });
          }
          return {
            kind: "rejected",
            code: ERROR_CODES.BID_TOO_LATE,
          } satisfies TxOutcome;
        }

        // §5.1 step 3: should be live but still stored as scheduled → materialize.
        if (status === "live" && auction.status === "scheduled") {
          await tx.markLive();
          pendingEvents.push({
            type: "status",
            auctionId,
            data: { status: "live" },
          });
        }

        // §5.1 step 4: pure domain decides (RN-02, 03, 04, 06, 10).
        const decision = placeBid(auction, bidderId, amount, nowMs);
        if (!decision.ok) {
          return {
            kind: "rejected",
            code: decision.code,
            params: decision.params,
          } satisfies TxOutcome;
        }

        // §5.1 step 5: insert with contiguous seq and update the auction row.
        const seq = auction.bidCount + 1;
        const bid = await tx.insertBid({ bidderId, amount, seq });
        await tx.applyAcceptedBid({
          bidderId,
          newPrice: decision.newPrice,
          newClosesAt: new Date(decision.newClosesAt),
        });

        pendingEvents.push({
          type: "bid",
          auctionId,
          data: {
            bidId: bid.id,
            bidderAlias: bid.bidderAlias,
            amount,
            seq,
            currentPrice: decision.newPrice,
            closesAt: new Date(decision.newClosesAt).toISOString(),
            acceptedAt: bid.acceptedAt.toISOString(),
          },
        });

        return {
          kind: "accepted",
          bidId: bid.id,
          seq,
          newPrice: decision.newPrice,
          newClosesAt: decision.newClosesAt,
        } satisfies TxOutcome;
      });
    } catch (err) {
      // RNF-015: hard rejections (NOT_FOUND, AUCTION_BUSY) are logged too.
      if (err instanceof UseCaseError) {
        this.deps.logger?.warn(
          { event: "bid.rejected", auctionId, bidderId, amount, code: err.code },
          "bid rejected",
        );
      }
      throw err;
    }

    // §5.1 step 6: publish AFTER commit, never inside the transaction.
    for (const event of pendingEvents) {
      this.deps.events.publish(event);
    }

    if (outcome.kind === "rejected") {
      this.deps.logger?.warn(
        {
          event: "bid.rejected",
          auctionId,
          bidderId,
          amount,
          code: outcome.code,
          params: outcome.params,
        },
        "bid rejected",
      );
      throw new UseCaseError(outcome.code, 409, undefined, outcome.params);
    }

    this.deps.logger?.info(
      {
        event: "bid.accepted",
        auctionId,
        bidderId,
        bidId: outcome.bidId,
        seq: outcome.seq,
        amount,
        currentPrice: outcome.newPrice,
      },
      "bid accepted",
    );

    return {
      bidId: outcome.bidId,
      auctionId,
      bidderId,
      amount,
      seq: outcome.seq,
      currentPrice: outcome.newPrice,
      closesAt: new Date(outcome.newClosesAt).toISOString(),
    };
  }
}
