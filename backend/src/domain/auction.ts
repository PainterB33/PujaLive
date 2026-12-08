import { MAX_COP_AMOUNT, MIN_COP_AMOUNT } from "./money.js";

/**
 * Auction domain rules (RN-01..RN-10, RF-002, RF-003).
 * Pure module: no IO, no framework, no external imports.
 * All timestamps are epoch milliseconds (UTC); the system clock is the only
 * source of "now" and is injected by callers.
 */

export const AUCTION_CATEGORIES = [
  "electronics",
  "home",
  "fashion",
  "sports",
  "books",
  "toys",
  "art",
  "other",
] as const;
export type AuctionCategory = (typeof AUCTION_CATEGORIES)[number];

export const AUCTION_STATUSES = ["scheduled", "live", "ended", "cancelled"] as const;
export type AuctionStatus = (typeof AUCTION_STATUSES)[number];

/** Business limits for auction creation (guide §6). */
export const AUCTION_RULES = {
  MIN_DURATION_SECONDS: 120, // 2 minutes
  MAX_DURATION_SECONDS: 7 * 24 * 60 * 60, // 7 days
  MIN_INCREMENT: 1_000,
  MAX_INCREMENT: 1_000_000,
  TITLE_MAX_LENGTH: 120,
  DESCRIPTION_MAX_LENGTH: 2_000,
} as const;

/** Timing fields needed to derive the effective status (§5.2). */
export interface AuctionTiming {
  /** Status stored in the database. */
  status: AuctionStatus;
  /** Epoch ms when the auction is scheduled to start. */
  startsAt: number;
  /** Epoch ms when bidding closes. */
  closesAt: number;
}

/**
 * Effective status derived from stored status + timestamps (RN-01, §5.2).
 * The database row is the truth; time decides `scheduled`/`live`/`ended`.
 * `cancelled` and `ended` stored states are terminal and always win.
 */
export function effectiveStatus(auction: AuctionTiming, now: number): AuctionStatus {
  if (auction.status === "cancelled" || auction.status === "ended") {
    return auction.status;
  }
  if (now < auction.startsAt) return "scheduled";
  if (now < auction.closesAt) return "live";
  return "ended";
}

/**
 * RN-08 / RF-003: the seller may only edit or cancel while the auction is
 * effectively `scheduled`. Ownership is checked by the caller.
 */
export function canEditOrCancel(auction: AuctionTiming, now: number): boolean {
  return effectiveStatus(auction, now) === "scheduled";
}

/** Raw creation payload after transport-level parsing (RF-002). */
export interface CreateAuctionInput {
  title: string;
  description: string;
  category: string;
  startingPrice: number;
  minIncrement: number;
  /** Epoch ms, strictly in the future. */
  startsAt: number;
  durationSeconds: number;
}

export interface AuctionFieldError {
  /** Field name as sent by the client (snake_case, matches the DB columns). */
  field: string;
  params?: Record<string, string | number | boolean>;
}

export interface ValidatedCreateAuction {
  title: string;
  description: string;
  category: AuctionCategory;
  startingPrice: number;
  minIncrement: number;
  startsAt: number;
  closesAt: number;
  durationSeconds: number;
}

export type CreateAuctionResult =
  { ok: true; value: ValidatedCreateAuction } | { ok: false; errors: AuctionFieldError[] };

function isCopIncrement(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value >= AUCTION_RULES.MIN_INCREMENT &&
    value <= AUCTION_RULES.MAX_INCREMENT
  );
}

function isValidDurationSeconds(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value >= AUCTION_RULES.MIN_DURATION_SECONDS &&
    value <= AUCTION_RULES.MAX_DURATION_SECONDS
  );
}

/**
 * Validates auction creation business rules (RF-002, RN-10).
 * Collects every violation so the client can highlight all fields at once.
 * The photo itself is validated by the PhotoStorage pipeline; its presence is
 * enforced by the use case, not here.
 */
export function validateCreateAuction(input: CreateAuctionInput, now: number): CreateAuctionResult {
  const errors: AuctionFieldError[] = [];

  const title = input.title.trim();
  if (title.length === 0 || title.length > AUCTION_RULES.TITLE_MAX_LENGTH) {
    errors.push({
      field: "title",
      params: { min: 1, max: AUCTION_RULES.TITLE_MAX_LENGTH },
    });
  }

  const description = input.description.trim();
  if (description.length === 0 || description.length > AUCTION_RULES.DESCRIPTION_MAX_LENGTH) {
    errors.push({
      field: "description",
      params: { min: 1, max: AUCTION_RULES.DESCRIPTION_MAX_LENGTH },
    });
  }

  if (!AUCTION_CATEGORIES.includes(input.category as AuctionCategory)) {
    errors.push({ field: "category" });
  }

  if (
    !Number.isInteger(input.startingPrice) ||
    input.startingPrice < MIN_COP_AMOUNT ||
    input.startingPrice > MAX_COP_AMOUNT
  ) {
    errors.push({
      field: "starting_price",
      params: { min: MIN_COP_AMOUNT, max: MAX_COP_AMOUNT },
    });
  }

  if (!isCopIncrement(input.minIncrement)) {
    errors.push({
      field: "min_increment",
      params: { min: AUCTION_RULES.MIN_INCREMENT, max: AUCTION_RULES.MAX_INCREMENT },
    });
  }

  if (!Number.isInteger(input.startsAt) || input.startsAt <= now) {
    errors.push({ field: "starts_at" });
  }

  if (!isValidDurationSeconds(input.durationSeconds)) {
    errors.push({
      field: "duration_seconds",
      params: {
        min: AUCTION_RULES.MIN_DURATION_SECONDS,
        max: AUCTION_RULES.MAX_DURATION_SECONDS,
      },
    });
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      title,
      description,
      category: input.category as AuctionCategory,
      startingPrice: input.startingPrice,
      minIncrement: input.minIncrement,
      startsAt: input.startsAt,
      closesAt: input.startsAt + input.durationSeconds * 1000,
      durationSeconds: input.durationSeconds,
    },
  };
}
