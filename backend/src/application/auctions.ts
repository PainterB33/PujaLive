import {
  canEditOrCancel,
  effectiveStatus,
  validateCreateAuction,
  type AuctionCategory,
  type AuctionStatus,
  type AuctionTiming,
  type CreateAuctionInput,
  type ValidatedCreateAuction,
} from "../domain/auction.js";
import { ERROR_CODES } from "../domain/errors.js";
import type { PaymentStatus } from "../domain/payment.js";
import { UseCaseError } from "./errors.js";
import type { Clock } from "./ports.js";

/**
 * Auction use cases (RF-002..RF-004, RN-08): create, edit, cancel, get, list.
 * Bids and live streaming arrive in F2/F3; this service owns the listing
 * lifecycle only. All status reads go through the domain's effectiveStatus.
 */

export interface AuctionRecord {
  id: string;
  sellerId: string;
  title: string;
  description: string;
  category: string;
  photoUrl: string;
  startingPrice: number;
  minIncrement: number;
  startsAt: Date;
  durationSeconds: number;
  closesAt: Date;
  status: AuctionStatus;
  currentPrice: number | null;
  bidCount: number;
  leaderId: string | null;
  winnerId: string | null;
  isDemo: boolean;
  createdAt: Date;
  /** Joined from users.alias — public views never expose emails (RNF-010). */
  sellerAlias: string;
  /** Joined from the winner's alias; null until the auction ends with a winner. */
  winnerAlias: string | null;
  /** Joined from the current leader's alias; null while there are no bids. */
  leaderAlias: string | null;
  /** Joined from `payments` (UNIQUE per auction); null until the auction ends with a winner. */
  payment: { status: PaymentStatus; amount: number; dueAt: Date } | null;
}

/** Public bid shape for the live room history (RNF-010: alias, never e-mail). */
export interface RecentBid {
  id: string;
  bidderAlias: string;
  amount: number;
  seq: number;
  acceptedAt: string;
}

/** Repository row for a bid joined with the bidder's public alias. */
export interface RecentBidRecord {
  id: string;
  bidderAlias: string;
  amount: number;
  seq: number;
  acceptedAt: Date;
}

export interface AuctionRepository {
  create(input: {
    sellerId: string;
    title: string;
    description: string;
    category: AuctionCategory;
    photoUrl: string;
    startingPrice: number;
    minIncrement: number;
    startsAt: Date;
    durationSeconds: number;
    closesAt: Date;
    status: AuctionStatus;
    isDemo: boolean;
  }): Promise<{ id: string }>;
  findById(id: string): Promise<AuctionRecord | null>;
  update(
    id: string,
    values: Partial<{
      title: string;
      description: string;
      category: AuctionCategory;
      photoUrl: string;
      startingPrice: number;
      minIncrement: number;
      startsAt: Date;
      durationSeconds: number;
      closesAt: Date;
      status: AuctionStatus;
    }>,
  ): Promise<{ id: string } | null>;
  list(params: {
    q?: string;
    category?: AuctionCategory;
    status?: AuctionStatus;
    page: number;
    pageSize: number;
    now: Date;
  }): Promise<{ rows: AuctionRecord[]; total: number }>;
  /** Latest accepted bids for the SSE snapshot, newest first (§5.3). */
  listRecentBids(auctionId: string, limit: number): Promise<RecentBidRecord[]>;
}

/** Public auction shape: alias, never e-mail (RNF-010). */
export interface PublicAuction {
  id: string;
  title: string;
  description: string;
  category: string;
  photoUrl: string;
  startingPrice: number;
  minIncrement: number;
  startsAt: string;
  closesAt: string;
  durationSeconds: number;
  status: AuctionStatus;
  currentPrice: number | null;
  bidCount: number;
  sellerAlias: string;
  isDemo: boolean;
  createdAt: string;
}

export interface AuctionDetail extends PublicAuction {
  /** Server clock at response time; the client derives its countdown skew (§5.3). */
  serverNow: string;
  winnerAlias: string | null;
  leaderAlias: string | null;
  /** Winner's payment state (§5.4); null when the auction has no payment. */
  payment: { status: PaymentStatus; amount: number; dueAt: string } | null;
}

/** Initial payload sent once when a client opens the auction stream (§5.3). */
export interface AuctionStreamSnapshot {
  auction: AuctionDetail;
  recentBids: RecentBid[];
  viewers: number;
}

export interface AuctionListResult {
  items: PublicAuction[];
  total: number;
  page: number;
  pageSize: number;
}

function toTiming(record: AuctionRecord): AuctionTiming {
  return {
    status: record.status,
    startsAt: record.startsAt.getTime(),
    closesAt: record.closesAt.getTime(),
  };
}

export function toPublicAuction(record: AuctionRecord, nowMs: number): PublicAuction {
  return {
    id: record.id,
    title: record.title,
    description: record.description,
    category: record.category,
    photoUrl: record.photoUrl,
    startingPrice: record.startingPrice,
    minIncrement: record.minIncrement,
    startsAt: record.startsAt.toISOString(),
    closesAt: record.closesAt.toISOString(),
    durationSeconds: record.durationSeconds,
    status: effectiveStatus(toTiming(record), nowMs),
    currentPrice: record.currentPrice,
    bidCount: record.bidCount,
    sellerAlias: record.sellerAlias,
    isDemo: record.isDemo,
    createdAt: record.createdAt.toISOString(),
  };
}

export interface AuctionServiceDeps {
  auctions: AuctionRepository;
  clock: Clock;
}

/** RF-009: the "Subasta demo" lot starts immediately and lasts 2 minutes. */
const DEMO_AUCTION_DURATION_SECONDS = 120;

export class AuctionService {
  constructor(private readonly deps: AuctionServiceDeps) {}

  private nowMs(): number {
    return this.deps.clock.now().getTime();
  }

  private validate(input: CreateAuctionInput, nowMs: number): ValidatedCreateAuction {
    const result = validateCreateAuction(input, nowMs);
    if (!result.ok) {
      const first = result.errors[0];
      throw new UseCaseError(ERROR_CODES.VALIDATION_ERROR, 400, first?.field, first?.params);
    }
    return result.value;
  }

  private async requireOwned(
    sellerId: string,
    auctionId: string,
    nowMs: number,
  ): Promise<AuctionRecord> {
    const record = await this.deps.auctions.findById(auctionId);
    if (!record) {
      throw new UseCaseError(ERROR_CODES.NOT_FOUND, 404);
    }
    if (record.sellerId !== sellerId) {
      throw new UseCaseError(ERROR_CODES.FORBIDDEN, 403);
    }
    if (!canEditOrCancel(toTiming(record), nowMs)) {
      throw new UseCaseError(ERROR_CODES.FORBIDDEN, 403);
    }
    return record;
  }

  /** RF-002: publish and schedule. `photoUrl` must come from PhotoStorage. */
  async create(
    sellerId: string,
    input: CreateAuctionInput,
    photoUrl: string | undefined,
  ): Promise<PublicAuction> {
    const nowMs = this.nowMs();
    const value = this.validate(input, nowMs);
    if (!photoUrl) {
      throw new UseCaseError(ERROR_CODES.VALIDATION_ERROR, 400, "photo");
    }
    const { id } = await this.deps.auctions.create({
      sellerId,
      title: value.title,
      description: value.description,
      category: value.category,
      photoUrl,
      startingPrice: value.startingPrice,
      minIncrement: value.minIncrement,
      startsAt: new Date(value.startsAt),
      durationSeconds: value.durationSeconds,
      closesAt: new Date(value.closesAt),
      status: "scheduled",
      isDemo: false,
    });
    const record = await this.deps.auctions.findById(id);
    if (!record) throw new UseCaseError(ERROR_CODES.INTERNAL_ERROR, 500);
    return toPublicAuction(record, nowMs);
  }

  /**
   * RF-009: one-click demo lot. Starts now and lasts 2 minutes, so it skips
   * the public create validation (which requires a future `startsAt`).
   * `photoUrl` must come from PhotoStorage, like a regular create.
   */
  async createDemo(sellerId: string, photoUrl: string | undefined): Promise<PublicAuction> {
    const nowMs = this.nowMs();
    if (!photoUrl) {
      throw new UseCaseError(ERROR_CODES.VALIDATION_ERROR, 400, "photo");
    }
    const now = new Date(nowMs);
    const { id } = await this.deps.auctions.create({
      sellerId,
      title: "Subasta demo relámpago",
      description: "Lote de demostración: empieza ya y dura 2 minutos.",
      category: "other",
      photoUrl,
      startingPrice: 50_000,
      minIncrement: 5_000,
      startsAt: now,
      durationSeconds: DEMO_AUCTION_DURATION_SECONDS,
      closesAt: new Date(nowMs + DEMO_AUCTION_DURATION_SECONDS * 1000),
      status: "live",
      isDemo: true,
    });
    const record = await this.deps.auctions.findById(id);
    if (!record) throw new UseCaseError(ERROR_CODES.INTERNAL_ERROR, 500);
    return toPublicAuction(record, nowMs);
  }

  /** RF-003: full replacement edit, only while effectively `scheduled` (RN-08). */
  async update(
    sellerId: string,
    auctionId: string,
    input: CreateAuctionInput,
    photoUrl: string | undefined,
  ): Promise<PublicAuction> {
    const nowMs = this.nowMs();
    const existing = await this.requireOwned(sellerId, auctionId, nowMs);
    const value = this.validate(input, nowMs);
    await this.deps.auctions.update(auctionId, {
      title: value.title,
      description: value.description,
      category: value.category,
      photoUrl: photoUrl ?? existing.photoUrl,
      startingPrice: value.startingPrice,
      minIncrement: value.minIncrement,
      startsAt: new Date(value.startsAt),
      durationSeconds: value.durationSeconds,
      closesAt: new Date(value.closesAt),
    });
    const record = await this.deps.auctions.findById(auctionId);
    if (!record) throw new UseCaseError(ERROR_CODES.INTERNAL_ERROR, 500);
    return toPublicAuction(record, nowMs);
  }

  /** RF-003: cancel, only while effectively `scheduled` (RN-08). */
  async cancel(sellerId: string, auctionId: string): Promise<PublicAuction> {
    const nowMs = this.nowMs();
    await this.requireOwned(sellerId, auctionId, nowMs);
    await this.deps.auctions.update(auctionId, { status: "cancelled" });
    const record = await this.deps.auctions.findById(auctionId);
    if (!record) throw new UseCaseError(ERROR_CODES.INTERNAL_ERROR, 500);
    return toPublicAuction(record, nowMs);
  }

  private toDetail(record: AuctionRecord, nowMs: number): AuctionDetail {
    return {
      ...toPublicAuction(record, nowMs),
      serverNow: new Date(nowMs).toISOString(),
      winnerAlias: record.winnerAlias,
      leaderAlias: record.leaderAlias,
      payment: record.payment
        ? {
            status: record.payment.status,
            amount: record.payment.amount,
            dueAt: record.payment.dueAt.toISOString(),
          }
        : null,
    };
  }

  /** RF-004 detail view; includes serverNow for the countdown (§5.3). */
  async getById(auctionId: string): Promise<AuctionDetail> {
    const nowMs = this.nowMs();
    const record = await this.deps.auctions.findById(auctionId);
    if (!record) {
      throw new UseCaseError(ERROR_CODES.NOT_FOUND, 404);
    }
    return this.toDetail(record, nowMs);
  }

  /**
   * SSE opening snapshot (§5.3): effective auction state, serverNow, the
   * latest 20 accepted bids with public aliases and the current viewer count.
   */
  async getStreamSnapshot(auctionId: string, viewers: number): Promise<AuctionStreamSnapshot> {
    const nowMs = this.nowMs();
    const [record, recent] = await Promise.all([
      this.deps.auctions.findById(auctionId),
      this.deps.auctions.listRecentBids(auctionId, 20),
    ]);
    if (!record) {
      throw new UseCaseError(ERROR_CODES.NOT_FOUND, 404);
    }
    return {
      auction: this.toDetail(record, nowMs),
      recentBids: recent.map((bid) => ({
        id: bid.id,
        bidderAlias: bid.bidderAlias,
        amount: bid.amount,
        seq: bid.seq,
        acceptedAt: bid.acceptedAt.toISOString(),
      })),
      viewers,
    };
  }

  /** RF-004: text/category/status filters with pagination. */
  async list(params: {
    q?: string;
    category?: AuctionCategory;
    status?: AuctionStatus;
    page: number;
    pageSize: number;
  }): Promise<AuctionListResult> {
    const nowMs = this.nowMs();
    const { rows, total } = await this.deps.auctions.list({
      ...params,
      now: new Date(nowMs),
    });
    return {
      items: rows.map((row) => toPublicAuction(row, nowMs)),
      total,
      page: params.page,
      pageSize: params.pageSize,
    };
  }
}
