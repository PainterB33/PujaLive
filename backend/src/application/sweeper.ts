import type { AppLogger, AuctionEvent, Clock, EventPublisher } from "./ports.js";

/**
 * State sweeper (§5.2, RF-007): derives auction states from timestamps so a
 * sleeping/restarted server never leaves stale state behind.
 *
 * Each sweep:
 *   1. finds auctions with a pending transition
 *      (`scheduled` past `starts_at`, or any open auction past `closes_at`)
 *   2. transitions each in its own transaction with FOR UPDATE SKIP LOCKED,
 *      re-verifying before writing (idempotent)
 *   3. expires `pending` payments past `due_at` (RN-09)
 *   4. deletes expired sessions (§5.6)
 *
 * `start()` runs one pass immediately at boot and then every interval; there
 * are no per-auction timers.
 */

export type SweepTransition =
  | { outcome: "live"; winnerId: null; winnerAlias: null; finalized: false }
  | {
      outcome: "ended";
      winnerId: string | null;
      winnerAlias: string | null;
      finalized: boolean;
    }
  | { outcome: "none" | "skipped"; winnerId: null; winnerAlias: null; finalized: false };

export interface SweepRepository {
  /** Ids of auctions that may need a transition at `now` (bounded batch). */
  listPendingAuctionIds(now: Date): Promise<string[]>;
  /**
   * Applies the pending transition for one auction inside its own
   * transaction. `skipped` means another worker holds the row lock.
   */
  transitionAuction(auctionId: string, now: Date, provider: string): Promise<SweepTransition>;
  /** Marks `pending` payments past `due_at` as `expired`; returns the count. */
  expirePayments(now: Date): Promise<number>;
  /** Deletes sessions past `expires_at`; returns the count. */
  deleteExpiredSessions(now: Date): Promise<number>;
}

export interface SweepReport {
  wentLive: number;
  ended: number;
  paymentsExpired: number;
  sessionsDeleted: number;
  /** Auctions whose transition threw; retried on the next pass. */
  errors: number;
}

export interface SweeperDeps {
  sweeps: SweepRepository;
  clock: Clock;
  events: EventPublisher;
  paymentProvider: string;
  /** Optional structured logger for sweep failures (ids and counts only). */
  logger?: AppLogger;
}

export class StateSweeper {
  private running = false;

  constructor(private readonly deps: SweeperDeps) {}

  async sweepOnce(): Promise<SweepReport> {
    // Overlapping ticks are skipped; SKIP LOCKED also guards multi-instance.
    if (this.running) {
      return { wentLive: 0, ended: 0, paymentsExpired: 0, sessionsDeleted: 0, errors: 0 };
    }
    this.running = true;
    try {
      const now = this.deps.clock.now();
      const report: SweepReport = {
        wentLive: 0,
        ended: 0,
        paymentsExpired: 0,
        sessionsDeleted: 0,
        errors: 0,
      };
      const pendingEvents: AuctionEvent[] = [];

      const ids = await this.deps.sweeps.listPendingAuctionIds(now);
      for (const auctionId of ids) {
        try {
          const transition = await this.deps.sweeps.transitionAuction(
            auctionId,
            now,
            this.deps.paymentProvider,
          );
          if (transition.outcome === "live") {
            report.wentLive += 1;
            pendingEvents.push({
              type: "status",
              auctionId,
              data: { status: "live" },
            });
          } else if (transition.outcome === "ended" && transition.finalized) {
            report.ended += 1;
            pendingEvents.push({
              type: "status",
              auctionId,
              data: { status: "ended", winnerAlias: transition.winnerAlias },
            });
          }
        } catch (err) {
          // One bad row must not stop the sweep; it is retried next pass.
          report.errors += 1;
          this.deps.logger?.warn(
            {
              event: "sweep.auction_failed",
              auctionId,
              error: err instanceof Error ? err.name : "unknown",
            },
            "auction transition failed",
          );
        }
      }

      // Events publish after each auction's own transaction already committed.
      for (const event of pendingEvents) {
        this.deps.events.publish(event);
      }

      report.paymentsExpired = await this.deps.sweeps.expirePayments(now);
      report.sessionsDeleted = await this.deps.sweeps.deleteExpiredSessions(now);
      return report;
    } finally {
      this.running = false;
    }
  }

  /**
   * Immediate pass at boot (§5.2) plus one every `intervalMs`.
   * Returns a stop function for graceful shutdown.
   */
  start(intervalMs: number): () => void {
    const run = (): void => {
      void this.sweepOnce().catch((err: unknown) => {
        this.deps.logger?.error(
          { event: "sweep.failed", error: err instanceof Error ? err.name : "unknown" },
          "state sweep failed",
        );
      });
    };
    run();
    const timer = setInterval(run, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }
}
