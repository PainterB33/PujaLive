import { effectiveStatus, type AuctionTiming } from "./auction.js";
import { ERROR_CODES } from "./errors.js";
import { isCopAmount } from "./money.js";

/**
 * Bid domain rules (RN-02, RN-03, RN-04, RN-06, RN-07, RN-09, RN-10; §5.1).
 * Pure module: no IO, no framework. The use case serializes concurrent bids
 * with `SELECT … FOR UPDATE` (RN-05); this function only decides whether the
 * amount is acceptable given the locked state.
 */

/** RN-06: an accepted bid with less than this much time left extends closing. */
export const BID_TIME_EXTENSION_MS = 30_000;

/** RN-09: the winner has this long to pay before the payment expires. */
export const PAYMENT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Bid-specific rejection codes (§5.6); aliases of the central ERROR_CODES. */
export const BID_REJECTION_CODES = {
  /** RN-02: the seller cannot bid on their own auction. */
  SELF_BID: ERROR_CODES.BID_SELF,
  /** RN-04: the auction is not live at server time. */
  AUCTION_NOT_LIVE: ERROR_CODES.AUCTION_NOT_LIVE,
  /** RN-03: amount below the required minimum for this bid. */
  BID_TOO_LOW: ERROR_CODES.BID_TOO_LOW,
  /** RN-10: amount is not an integer COP value in the allowed range. */
  BID_INVALID_AMOUNT: ERROR_CODES.BID_INVALID_AMOUNT,
  /** RN-04/§5.1: the auction already closed; it is finalized by the use case. */
  BID_TOO_LATE: ERROR_CODES.BID_TOO_LATE,
} as const;

export type BidRejectionCode = (typeof BID_REJECTION_CODES)[keyof typeof BID_REJECTION_CODES];

/** Auction state needed to evaluate a bid (a subset of the locked row). */
export interface BiddableAuction extends AuctionTiming {
  sellerId: string;
  startingPrice: number;
  minIncrement: number;
  /** Current accepted price; null while the auction has no bids. */
  currentPrice: number | null;
}

export type PlaceBidResult =
  | { ok: true; newPrice: number; newClosesAt: number }
  | { ok: false; code: BidRejectionCode; params?: Record<string, number> };

function reject(code: BidRejectionCode, params?: Record<string, number>): PlaceBidResult {
  return { ok: false, code, params };
}

/**
 * Evaluates a bid against the locked auction state (RN-02..RN-06, RN-10).
 * `now` is the server clock in epoch ms; the caller guarantees the auction row
 * is locked so concurrent bids are serialized (RN-05).
 *
 * RN-07 (bids are never edited or deleted) is enforced by the schema and the
 * repository, not by this function.
 */
export function placeBid(
  auction: BiddableAuction,
  bidderId: string,
  amount: number,
  now: number,
): PlaceBidResult {
  const status = effectiveStatus(auction, now);
  if (status === "ended") {
    // §5.1 step 3: the use case finalizes the auction and reports BID_TOO_LATE.
    return reject(BID_REJECTION_CODES.BID_TOO_LATE);
  }
  if (status !== "live") {
    // scheduled or cancelled
    return reject(BID_REJECTION_CODES.AUCTION_NOT_LIVE);
  }

  if (bidderId === auction.sellerId) {
    return reject(BID_REJECTION_CODES.SELF_BID);
  }

  if (!isCopAmount(amount)) {
    return reject(BID_REJECTION_CODES.BID_INVALID_AMOUNT);
  }

  const required =
    auction.currentPrice === null
      ? auction.startingPrice
      : auction.currentPrice + auction.minIncrement;
  if (amount < required) {
    return reject(BID_REJECTION_CODES.BID_TOO_LOW, { min: required });
  }

  // RN-06: bids inside the last 30 s push the close to 30 s after this bid.
  const remainingMs = auction.closesAt - now;
  const newClosesAt =
    remainingMs < BID_TIME_EXTENSION_MS ? now + BID_TIME_EXTENSION_MS : auction.closesAt;

  return { ok: true, newPrice: amount, newClosesAt };
}
