import type { AppLogger, Clock, EmailSender } from "./ports.js";

/**
 * Auction start notices (RF-013, RN-11): one email per verified registrant
 * when their auction is about to start. Runs on its own interval; sending is
 * best effort — `email_sent_at` is written only after a successful send, and
 * a per-registration cooldown keeps a failing provider from being hammered.
 */

export interface EmailNoticeRecord {
  userId: string;
  auctionId: string;
  email: string;
  auctionTitle: string;
  startsAt: Date;
}

export interface AuctionNoticeRepository {
  /** Registrations due for the start email: verified, non-demo, unsent. */
  listPending(params: { now: Date; until: Date }): Promise<EmailNoticeRecord[]>;
  markSent(userId: string, auctionId: string, at: Date): Promise<void>;
}

export interface AuctionNoticeServiceDeps {
  notices: AuctionNoticeRepository;
  email: EmailSender;
  clock: Clock;
  appBaseUrl: string;
  logger?: AppLogger;
  /** How far ahead of `starts_at` the notice may go out (default 10 min). */
  windowMinutes?: number;
  /** Minimum delay between two send attempts for the same registration. */
  retryCooldownMs?: number;
}

const DEFAULT_WINDOW_MINUTES = 10;
const DEFAULT_RETRY_COOLDOWN_MS = 60_000;

export class AuctionNoticeService {
  private readonly windowMinutes: number;
  private readonly retryCooldownMs: number;
  private readonly lastAttempt = new Map<string, number>();
  private running = false;

  constructor(private readonly deps: AuctionNoticeServiceDeps) {
    this.windowMinutes = deps.windowMinutes ?? DEFAULT_WINDOW_MINUTES;
    this.retryCooldownMs = deps.retryCooldownMs ?? DEFAULT_RETRY_COOLDOWN_MS;
  }

  async runOnce(): Promise<{ sent: number; failed: number; skipped: number }> {
    // Overlapping ticks are skipped, like the state sweeper (§5.2).
    if (this.running) return { sent: 0, failed: 0, skipped: 0 };
    this.running = true;
    try {
      const now = this.deps.clock.now();
      this.pruneAttempts(now.getTime());
      const until = new Date(now.getTime() + this.windowMinutes * 60_000);
      const pending = await this.deps.notices.listPending({ now, until });

      let sent = 0;
      let failed = 0;
      let skipped = 0;
      for (const notice of pending) {
        const key = `${notice.userId}:${notice.auctionId}`;
        const last = this.lastAttempt.get(key);
        if (last !== undefined && now.getTime() - last < this.retryCooldownMs) {
          skipped += 1;
          continue;
        }
        this.lastAttempt.set(key, now.getTime());
        try {
          await this.deps.email.send({
            to: notice.email,
            subject: `«${notice.auctionTitle}» está por empezar en PujaLive`,
            text: [
              "Hola,",
              "",
              `El lote «${notice.auctionTitle}» al que te inscribiste en PujaLive`,
              `empieza el ${formatStartsAt(notice.startsAt)}.`,
              "",
              `Entra a la sala: ${this.deps.appBaseUrl}/auctions/${notice.auctionId}`,
              "",
              "Recibes este correo porque verificaste tu cuenta y te inscribiste",
              "a esta subasta. Si no fuiste tú, ignora este mensaje.",
            ].join("\n"),
          });
          // RN-11/RF-013: the marker is written only after a successful send.
          await this.deps.notices.markSent(notice.userId, notice.auctionId, now);
          sent += 1;
        } catch (err) {
          failed += 1;
          this.deps.logger?.warn(
            {
              event: "email.notice_failed",
              auctionId: notice.auctionId,
              userId: notice.userId,
              // Sender errors carry only a provider status — never PII (RNF-015).
              error: err instanceof Error ? err.message : "unknown",
            },
            "auction notice email failed",
          );
        }
      }
      return { sent, failed, skipped };
    } finally {
      this.running = false;
    }
  }

  /** Immediate pass plus one every `intervalMs`; returns a stop function. */
  start(intervalMs: number): () => void {
    const run = (): void => {
      void this.runOnce().catch((err: unknown) => {
        this.deps.logger?.error(
          {
            event: "email.notice_sweep_failed",
            error: err instanceof Error ? err.name : "unknown",
          },
          "auction notice sweep failed",
        );
      });
    };
    run();
    const timer = setInterval(run, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  private pruneAttempts(nowMs: number): void {
    for (const [key, at] of this.lastAttempt) {
      if (nowMs - at >= this.retryCooldownMs) this.lastAttempt.delete(key);
    }
  }
}

function formatStartsAt(startsAt: Date): string {
  return new Intl.DateTimeFormat("es-CO", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "America/Bogota",
  }).format(startsAt);
}
