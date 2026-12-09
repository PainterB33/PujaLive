import { describe, expect, it } from "vitest";
import {
  AUCTION_RULES,
  canEditOrCancel,
  effectiveStatus,
  validateCreateAuction,
  type AuctionTiming,
  type CreateAuctionInput,
} from "../../src/domain/auction.js";

const MINUTE = 60_000;
const NOW = 1_800_000_000_000; // fixed epoch ms

function timing(partial: Partial<AuctionTiming> & Pick<AuctionTiming, "status">): AuctionTiming {
  return { startsAt: NOW + MINUTE, closesAt: NOW + 10 * MINUTE, ...partial };
}

function validInput(partial: Partial<CreateAuctionInput> = {}): CreateAuctionInput {
  return {
    title: "Vintage camera",
    description: "Fully mechanical, tested",
    category: "electronics",
    startingPrice: 50_000,
    minIncrement: 5_000,
    startsAt: NOW + MINUTE,
    durationSeconds: 120,
    ...partial,
  };
}

describe("effectiveStatus (RN-01, §5.2)", () => {
  it("is scheduled before starts_at", () => {
    expect(effectiveStatus(timing({ status: "scheduled" }), NOW)).toBe("scheduled");
  });

  it("is live between starts_at and closes_at", () => {
    expect(effectiveStatus(timing({ status: "scheduled" }), NOW + MINUTE)).toBe("live");
    expect(effectiveStatus(timing({ status: "live" }), NOW + 5 * MINUTE)).toBe("live");
  });

  it("is ended at closes_at and after", () => {
    const auction = timing({ status: "live", closesAt: NOW + 5 * MINUTE });
    expect(effectiveStatus(auction, NOW + 5 * MINUTE)).toBe("ended");
    expect(effectiveStatus(auction, NOW + 60 * MINUTE)).toBe("ended");
  });

  it("is ended when a scheduled auction's closes_at already passed (server slept)", () => {
    const auction = timing({
      status: "scheduled",
      startsAt: NOW - 10 * MINUTE,
      closesAt: NOW - MINUTE,
    });
    expect(effectiveStatus(auction, NOW)).toBe("ended");
  });

  it("keeps cancelled and ended stored states terminal", () => {
    expect(effectiveStatus(timing({ status: "cancelled" }), NOW)).toBe("cancelled");
    expect(effectiveStatus(timing({ status: "ended" }), NOW)).toBe("ended");
    expect(effectiveStatus(timing({ status: "cancelled", closesAt: NOW - 1 }), NOW)).toBe(
      "cancelled",
    );
  });
});

describe("canEditOrCancel (RN-08, RF-003)", () => {
  it("allows editing/cancelling a scheduled auction", () => {
    expect(canEditOrCancel(timing({ status: "scheduled" }), NOW)).toBe(true);
  });

  it.each([
    ["live", { startsAt: NOW - MINUTE, closesAt: NOW + MINUTE }],
    ["ended", { startsAt: NOW - 10 * MINUTE, closesAt: NOW - MINUTE }],
    ["cancelled", { startsAt: NOW - 10 * MINUTE, closesAt: NOW - MINUTE }],
  ] as const)("rejects editing/cancelling a %s auction", (status, times) => {
    expect(canEditOrCancel(timing({ status, ...times }), NOW)).toBe(false);
  });

  it("rejects once starts_at has passed even if still stored as scheduled", () => {
    const auction = timing({ status: "scheduled", startsAt: NOW - MINUTE });
    expect(canEditOrCancel(auction, NOW)).toBe(false);
  });
});

describe("validateCreateAuction (RF-002, RN-10)", () => {
  it("accepts a valid payload and computes closes_at", () => {
    const result = validateCreateAuction(validInput(), NOW);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.closesAt).toBe(NOW + MINUTE + 120_000);
      expect(result.value.category).toBe("electronics");
    }
  });

  it("rejects a start in the past or exactly now", () => {
    for (const startsAt of [NOW - MINUTE, NOW]) {
      const result = validateCreateAuction(validInput({ startsAt }), NOW);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.map((e) => e.field)).toContain("starts_at");
      }
    }
  });

  it.each([9_999, 20_000_001, 50_000.5])(
    "rejects starting_price %s outside RN-10",
    (startingPrice) => {
      const result = validateCreateAuction(validInput({ startingPrice }), NOW);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const error = result.errors.find((e) => e.field === "starting_price");
        expect(error?.params).toMatchObject({ min: 10_000, max: 20_000_000 });
      }
    },
  );

  it.each([AUCTION_RULES.MIN_INCREMENT - 1, AUCTION_RULES.MAX_INCREMENT + 1, 500.5])(
    "rejects min_increment %s outside the allowed range",
    (minIncrement) => {
      const result = validateCreateAuction(validInput({ minIncrement }), NOW);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.map((e) => e.field)).toContain("min_increment");
      }
    },
  );

  it.each([AUCTION_RULES.MIN_DURATION_SECONDS - 1, AUCTION_RULES.MAX_DURATION_SECONDS + 1, 90.5])(
    "rejects duration_seconds %s outside 2min-7d",
    (durationSeconds) => {
      const result = validateCreateAuction(validInput({ durationSeconds }), NOW);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.map((e) => e.field)).toContain("duration_seconds");
      }
    },
  );

  it("accepts the duration boundaries", () => {
    for (const durationSeconds of [
      AUCTION_RULES.MIN_DURATION_SECONDS,
      AUCTION_RULES.MAX_DURATION_SECONDS,
    ]) {
      expect(validateCreateAuction(validInput({ durationSeconds }), NOW).ok).toBe(true);
    }
  });

  it("rejects an unknown category", () => {
    const result = validateCreateAuction(validInput({ category: "cars" }), NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => e.field)).toContain("category");
    }
  });

  it.each(["", "   "])("rejects an empty title %j", (title) => {
    const result = validateCreateAuction(validInput({ title }), NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => e.field)).toContain("title");
    }
  });

  it("trims title and description", () => {
    const result = validateCreateAuction(
      validInput({ title: "  Camera  ", description: "  Nice  " }),
      NOW,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.title).toBe("Camera");
      expect(result.value.description).toBe("Nice");
    }
  });

  it("reports every violation at once", () => {
    const result = validateCreateAuction(
      validInput({
        title: "",
        category: "nope",
        startingPrice: 1,
        startsAt: NOW - 1,
      }),
      NOW,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const fields = result.errors.map((e) => e.field);
      expect(fields).toEqual(
        expect.arrayContaining(["title", "category", "starting_price", "starts_at"]),
      );
    }
  });
});
