import { effectiveStatus } from "../domain/auction.js";
import { ERROR_CODES } from "../domain/errors.js";
import {
  toPublicAuction,
  type AuctionListResult,
  type AuctionRecord,
  type AuctionRepository,
  type PublicAuction,
} from "./auctions.js";
import { UseCaseError } from "./errors.js";
import type { Clock } from "./ports.js";

/**
 * Registration use cases (RF-011, §6, §7): users subscribe to scheduled
 * auctions to get the in-app/email notice (RF-012/RF-013). The
 * `registrations` PK (user_id, auction_id) makes registration idempotent —
 * registering twice never duplicates the "mis subastas" entry.
 */

export interface RegistrationRepository {
  /** Idempotent upsert on PRIMARY KEY (user_id, auction_id). */
  register(userId: string, auctionId: string): Promise<void>;
  /** Removes the row; returns true when one existed. */
  unregister(userId: string, auctionId: string): Promise<boolean>;
  /** The user's registered auctions, soonest start first. */
  listForUser(
    userId: string,
    params: { page: number; pageSize: number; now: Date },
  ): Promise<{ rows: AuctionRecord[]; total: number }>;
  /**
   * RF-012: registered auctions starting within `(now, until]`, soonest
   * first. Cancelled lots are excluded; `started` ones fall out of the
   * window naturally because `starts_at > now` is required.
   */
  listUpcomingForUser(userId: string, params: { now: Date; until: Date }): Promise<AuctionRecord[]>;
  isRegistered(userId: string, auctionId: string): Promise<boolean>;
}

export interface RegistrationServiceDeps {
  registrations: RegistrationRepository;
  auctions: AuctionRepository;
  clock: Clock;
}

export class RegistrationService {
  constructor(private readonly deps: RegistrationServiceDeps) {}

  private nowMs(): number {
    return this.deps.clock.now().getTime();
  }

  /** RF-011: subscribe to a scheduled auction (idempotent). */
  async register(userId: string, auctionId: string): Promise<PublicAuction> {
    const nowMs = this.nowMs();
    const record = await this.deps.auctions.findById(auctionId);
    if (!record) {
      throw new UseCaseError(ERROR_CODES.NOT_FOUND, 404);
    }
    const timing = {
      status: record.status,
      startsAt: record.startsAt.getTime(),
      closesAt: record.closesAt.getTime(),
    };
    if (effectiveStatus(timing, nowMs) !== "scheduled") {
      throw new UseCaseError(ERROR_CODES.AUCTION_NOT_SCHEDULED, 409);
    }
    await this.deps.registrations.register(userId, auctionId);
    return toPublicAuction(record, nowMs);
  }

  /** Removes a subscription; 404 when there was nothing to remove. */
  async unregister(userId: string, auctionId: string): Promise<void> {
    const removed = await this.deps.registrations.unregister(userId, auctionId);
    if (!removed) {
      throw new UseCaseError(ERROR_CODES.NOT_FOUND, 404);
    }
  }

  /** "Mis subastas": the auctions the user registered for, paginated. */
  async listMine(
    userId: string,
    params: { page: number; pageSize: number },
  ): Promise<AuctionListResult> {
    const nowMs = this.nowMs();
    const { rows, total } = await this.deps.registrations.listForUser(userId, {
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

  /**
   * RF-012: registered auctions starting within the next `withinMinutes`
   * (default 10). The front polls this while a session is open and shows the
   * in-app notice; it is a pure read — nothing is marked here.
   */
  async listUpcoming(userId: string, withinMinutes = 10): Promise<{ items: PublicAuction[] }> {
    const nowMs = this.nowMs();
    const now = new Date(nowMs);
    const until = new Date(nowMs + withinMinutes * 60_000);
    const rows = await this.deps.registrations.listUpcomingForUser(userId, { now, until });
    return { items: rows.map((row) => toPublicAuction(row, nowMs)) };
  }

  /** Whether the user is subscribed (used by the detail view state). */
  async isRegistered(userId: string, auctionId: string): Promise<boolean> {
    return this.deps.registrations.isRegistered(userId, auctionId);
  }
}
