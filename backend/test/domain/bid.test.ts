import { describe, expect, it } from "vitest";
import {
  BID_REJECTION_CODES,
  BID_TIME_EXTENSION_MS,
  PAYMENT_WINDOW_MS,
  placeBid,
  type BiddableAuction,
} from "../../src/domain/bid.js";
import { MIN_COP_AMOUNT, MAX_COP_AMOUNT } from "../../src/domain/money.js";

const MINUTE = 60_000;
const NOW = 1_800_000_000_000; // fixed epoch ms
const SELLER = "seller-1";
const BIDDER = "bidder-1";

/** Live auction: started a minute ago, closes in 10 minutes, no bids yet. */
function auction(partial: Partial<BiddableAuction> = {}): BiddableAuction {
  return {
    status: "live",
    startsAt: NOW - MINUTE,
    closesAt: NOW + 10 * MINUTE,
    sellerId: SELLER,
    startingPrice: 50_000,
    minIncrement: 5_000,
    currentPrice: null,
    ...partial,
  };
}

describe("placeBid — RN-04 (only live, server time)", () => {
  it("rejects a bid on a scheduled auction", () => {
    const result = placeBid(
      auction({ status: "scheduled", startsAt: NOW + MINUTE }),
      BIDDER,
      50_000,
      NOW,
    );
    expect(result).toEqual({ ok: false, code: BID_REJECTION_CODES.AUCTION_NOT_LIVE });
  });

  it("rejects a bid on a cancelled auction", () => {
    const result = placeBid(auction({ status: "cancelled" }), BIDDER, 50_000, NOW);
    expect(result).toEqual({ ok: false, code: BID_REJECTION_CODES.AUCTION_NOT_LIVE });
  });

  it("rejects a bid at closes_at and after (boundary is exclusive)", () => {
    const state = auction({ closesAt: NOW + 5 * MINUTE });
    for (const now of [NOW + 5 * MINUTE, NOW + 6 * MINUTE]) {
      const result = placeBid(state, BIDDER, 50_000, now);
      expect(result).toEqual({ ok: false, code: BID_REJECTION_CODES.BID_TOO_LATE });
    }
  });

  it("rejects BID_TOO_LATE when a stored scheduled auction already closed (slept server)", () => {
    const state = auction({
      status: "scheduled",
      startsAt: NOW - 10 * MINUTE,
      closesAt: NOW - MINUTE,
    });
    expect(placeBid(state, BIDDER, 50_000, NOW)).toEqual({
      ok: false,
      code: BID_REJECTION_CODES.BID_TOO_LATE,
    });
  });

  it("accepts a bid stored as scheduled once starts_at passed but before closes_at", () => {
    const state = auction({ status: "scheduled", startsAt: NOW - MINUTE });
    const result = placeBid(state, BIDDER, 50_000, NOW);
    expect(result.ok).toBe(true);
  });
});

describe("placeBid — RN-02 (no self bids)", () => {
  it("rejects the seller bidding on their own auction", () => {
    const result = placeBid(auction(), SELLER, 50_000, NOW);
    expect(result).toEqual({ ok: false, code: BID_REJECTION_CODES.SELF_BID });
  });

  it("accepts a different bidder on the same auction", () => {
    const result = placeBid(auction(), BIDDER, 50_000, NOW);
    expect(result.ok).toBe(true);
  });
});

describe("placeBid — RN-10 (integer COP amounts)", () => {
  it.each([MIN_COP_AMOUNT - 1, MAX_COP_AMOUNT + 1, 50_000.5, Number.NaN])(
    "rejects invalid amount %s",
    (amount) => {
      const result = placeBid(auction(), BIDDER, amount, NOW);
      expect(result).toEqual({ ok: false, code: BID_REJECTION_CODES.BID_INVALID_AMOUNT });
    },
  );

  it("accepts amounts at the RN-10 boundaries", () => {
    const state = auction({ startingPrice: MIN_COP_AMOUNT });
    expect(placeBid(state, BIDDER, MIN_COP_AMOUNT, NOW).ok).toBe(true);
    expect(placeBid(state, BIDDER, MAX_COP_AMOUNT, NOW).ok).toBe(true);
  });
});

describe("placeBid — RN-03 (first bid ≥ start, then + increment)", () => {
  it("rejects the first bid below starting_price", () => {
    const result = placeBid(auction(), BIDDER, 49_999, NOW);
    expect(result).toEqual({
      ok: false,
      code: BID_REJECTION_CODES.BID_TOO_LOW,
      params: { min: 50_000 },
    });
  });

  it("accepts the first bid equal to starting_price", () => {
    const result = placeBid(auction(), BIDDER, 50_000, NOW);
    expect(result).toEqual({ ok: true, newPrice: 50_000, newClosesAt: NOW + 10 * MINUTE });
  });

  it("requires current_price + min_increment on subsequent bids", () => {
    const state = auction({ currentPrice: 60_000 });
    expect(placeBid(state, BIDDER, 64_999, NOW)).toEqual({
      ok: false,
      code: BID_REJECTION_CODES.BID_TOO_LOW,
      params: { min: 65_000 },
    });
    expect(placeBid(state, BIDDER, 65_000, NOW).ok).toBe(true);
  });

  it("accepts a bid above the minimum", () => {
    const state = auction({ currentPrice: 60_000 });
    const result = placeBid(state, BIDDER, 80_000, NOW);
    expect(result).toEqual({ ok: true, newPrice: 80_000, newClosesAt: NOW + 10 * MINUTE });
  });
});

describe("placeBid — RN-06 (closing extension under 30 s)", () => {
  it("keeps closes_at when more than 30 s remain", () => {
    const state = auction({ closesAt: NOW + BID_TIME_EXTENSION_MS + 1 });
    const result = placeBid(state, BIDDER, 50_000, NOW);
    expect(result).toEqual({ ok: true, newPrice: 50_000, newClosesAt: state.closesAt });
  });

  it("keeps closes_at when exactly 30 s remain (rule is strictly < 30 s)", () => {
    const state = auction({ closesAt: NOW + BID_TIME_EXTENSION_MS });
    const result = placeBid(state, BIDDER, 50_000, NOW);
    expect(result).toEqual({ ok: true, newPrice: 50_000, newClosesAt: state.closesAt });
  });

  it("extends the close to 30 s after the bid when less than 30 s remain", () => {
    const state = auction({ closesAt: NOW + 10_000 });
    const result = placeBid(state, BIDDER, 50_000, NOW);
    expect(result).toEqual({
      ok: true,
      newPrice: 50_000,
      newClosesAt: NOW + BID_TIME_EXTENSION_MS,
    });
  });
});

describe("closing rules — RN-09 (payment window)", () => {
  it("defines the 24 h payment window constant", () => {
    expect(PAYMENT_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
  });
});
