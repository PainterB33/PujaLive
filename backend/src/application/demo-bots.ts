import { effectiveStatus } from "../domain/auction.js";
import { aliasBaseFromName } from "../domain/auth.js";
import { ERROR_CODES } from "../domain/errors.js";
import type { AuthUserRecord, UserRepository } from "./auth.js";
import type { AuctionRepository } from "./auctions.js";
import { UseCaseError } from "./errors.js";
import type { AppLogger, Clock, RandomSource } from "./ports.js";

/**
 * RF-014 demo bidders: up to three bot accounts that join a demo auction and
 * place the minimum allowed bid every few seconds, stopping at a price cap.
 * No strategies, weights or configuration — fixed cadence and cap (§6).
 *
 * Bots are real `users` rows (is_demo = true) so bids flow through the same
 * PlaceBid use case, locking, events and history as human bids (RN-05, RN-07).
 * Each runner is an in-memory interval keyed by auction id; it stops by
 * itself when the auction leaves `live` or the cap is reached.
 */

export const DEMO_BOT_COUNT = 3;
export const DEMO_BOT_TICK_MS = 4_000;
/** "Hasta un tope": bots stop once the required minimum exceeds 3× starting price. */
const DEMO_BOT_PRICE_CAP_MULTIPLIER = 3;

const DEMO_BOT_NAMES = ["Bot Fuego", "Bot Trueno", "Bot Rayo"] as const;
const DEMO_BOT_EMAILS = [
  "bot-fuego@pujalive.local",
  "bot-trueno@pujalive.local",
  "bot-rayo@pujalive.local",
] as const;
const DEMO_GUEST_EMAIL = "demo-guest@pujalive.local";
const DEMO_GUEST_NAME = "Demo Guest";

const ALIAS_MAX_ATTEMPTS = 10;
const ALIAS_SUFFIX_MIN = 1000;
const ALIAS_SUFFIX_SPAN = 9000;

/** Narrow port satisfied by BidService; fakes implement it in tests. */
export interface DemoBotBidder {
  placeBid(bidderId: string, auctionId: string, amount: number): Promise<unknown>;
}

export interface DemoBotServiceDeps {
  users: UserRepository;
  auctions: AuctionRepository;
  bids: DemoBotBidder;
  clock: Clock;
  random: RandomSource;
  logger?: AppLogger;
  /** Override for tests; defaults to DEMO_BOT_TICK_MS. */
  tickMs?: number;
}

interface Runner {
  timer: ReturnType<typeof setInterval>;
  /** Round-robin cursor over the bot ids. */
  index: number;
  /** Skips a tick while the previous one is still in flight. */
  running: boolean;
}

export class DemoBotService {
  private readonly runners = new Map<string, Runner>();

  constructor(private readonly deps: DemoBotServiceDeps) {}

  /**
   * Starts (or returns the already-running) bot runner for a demo auction.
   * Idempotent per auction: repeated calls never spawn duplicate bidders.
   */
  async activate(auctionId: string): Promise<{ bots: number }> {
    const record = await this.deps.auctions.findById(auctionId);
    if (!record) {
      throw new UseCaseError(ERROR_CODES.NOT_FOUND, 404);
    }
    if (!record.isDemo) {
      throw new UseCaseError(ERROR_CODES.AUCTION_NOT_DEMO, 403);
    }
    if (this.runners.has(auctionId)) {
      return { bots: DEMO_BOT_COUNT };
    }
    const botIds = await this.ensureBots();
    // ensureBots awaits: a concurrent activate may have won meanwhile.
    if (this.runners.has(auctionId)) {
      return { bots: DEMO_BOT_COUNT };
    }
    const runner: Runner = {
      index: 0,
      running: false,
      timer: setInterval(() => {
        if (runner.running) return;
        runner.running = true;
        void this.tick(auctionId, botIds, runner)
          .catch((err: unknown) => {
            this.deps.logger?.warn(
              { event: "demo-bots.tick.error", auctionId, err },
              "demo bot tick failed",
            );
          })
          .finally(() => {
            runner.running = false;
          });
      }, this.deps.tickMs ?? DEMO_BOT_TICK_MS),
    };
    runner.timer.unref?.();
    this.runners.set(auctionId, runner);
    this.deps.logger?.info({ event: "demo-bots.activated", auctionId }, "demo bots activated");
    return { bots: botIds.length };
  }

  /** Stops every runner; called on graceful shutdown. */
  stopAll(): void {
    for (const auctionId of [...this.runners.keys()]) {
      this.stop(auctionId);
    }
  }

  private stop(auctionId: string): void {
    const runner = this.runners.get(auctionId);
    if (!runner) return;
    clearInterval(runner.timer);
    this.runners.delete(auctionId);
  }

  private async tick(auctionId: string, botIds: string[], runner: Runner): Promise<void> {
    const record = await this.deps.auctions.findById(auctionId);
    const nowMs = this.deps.clock.now().getTime();
    const live =
      record !== null &&
      effectiveStatus(
        {
          status: record.status,
          startsAt: record.startsAt.getTime(),
          closesAt: record.closesAt.getTime(),
        },
        nowMs,
      ) === "live";
    if (!record || !live) {
      this.stop(auctionId);
      return;
    }
    const required =
      record.currentPrice === null
        ? record.startingPrice
        : record.currentPrice + record.minIncrement;
    const cap = record.startingPrice * DEMO_BOT_PRICE_CAP_MULTIPLIER;
    if (required > cap) {
      this.stop(auctionId);
      return;
    }
    const botId = botIds[runner.index % botIds.length];
    runner.index += 1;
    if (!botId) return;
    try {
      await this.deps.bids.placeBid(botId, auctionId, required);
    } catch (err) {
      // Best effort: a human may have outbid the minimum since the read, or
      // the auction just closed. The next tick re-reads fresh state.
      this.deps.logger?.warn(
        { event: "demo-bots.bid.rejected", auctionId, botId, err },
        "demo bot bid rejected",
      );
    }
  }

  /**
   * Lazily creates the three bot accounts (idempotent by e-mail). A real demo
   * guest is created first when missing so `findDemoUser()` — which picks the
   * earliest is_demo row — can never resolve to a bot on a fresh database.
   */
  private async ensureBots(): Promise<string[]> {
    if (!(await this.deps.users.findDemoUser())) {
      await this.createDemoUser({ name: DEMO_GUEST_NAME, email: DEMO_GUEST_EMAIL });
    }
    const ids: string[] = [];
    for (let i = 0; i < DEMO_BOT_COUNT; i++) {
      const email = DEMO_BOT_EMAILS[i];
      const name = DEMO_BOT_NAMES[i];
      if (!email || !name) continue;
      const existing = await this.deps.users.findByEmail(email);
      if (existing) {
        ids.push(existing.id);
        continue;
      }
      ids.push((await this.createDemoUser({ name, email })).id);
    }
    return ids;
  }

  private async createDemoUser(input: {
    name: string;
    email: string;
  }): Promise<AuthUserRecord> {
    const base = aliasBaseFromName(input.name);
    for (let attempt = 0; attempt < ALIAS_MAX_ATTEMPTS; attempt++) {
      const alias = `${base}-${ALIAS_SUFFIX_MIN + this.deps.random.int(ALIAS_SUFFIX_SPAN)}`;
      if (await this.deps.users.aliasExists(alias)) continue;
      try {
        return await this.deps.users.create({
          ...input,
          alias,
          passwordHash: null,
          isDemo: true,
        });
      } catch (error) {
        const pgError = error as { code?: string; constraint?: string };
        if (pgError.code === "23505" && pgError.constraint === "users_alias_unique") continue;
        // Lost an e-mail race: reuse whoever won.
        if (pgError.code === "23505") {
          const existing = await this.deps.users.findByEmail(input.email);
          if (existing) return existing;
        }
        throw error;
      }
    }
    throw new UseCaseError(ERROR_CODES.INTERNAL_ERROR, 500);
  }
}
