import { ERROR_CODES } from "../domain/errors.js";
import type { AuthUserRecord, UserRepository } from "./auth.js";
import { UseCaseError } from "./errors.js";
import type { AppLogger, Clock, EmailSender, SessionTokens } from "./ports.js";

/**
 * Email verification (RF-013, RN-11): on registration a single-use token is
 * emailed; opening the link marks `users.email_verified_at`. Only verified
 * addresses ever receive auction notices. Sending is best effort — a mail
 * failure never blocks registration or the product flow.
 */

export interface EmailVerificationRepository {
  create(input: { tokenHash: string; userId: string; expiresAt: Date }): Promise<void>;
  /** Returns the user id when the token exists and has not expired. */
  findValid(tokenHash: string, now: Date): Promise<{ userId: string } | null>;
  delete(tokenHash: string): Promise<void>;
  /** Sets `email_verified_at` when still null; true when a row was updated. */
  markUserVerified(userId: string, at: Date): Promise<boolean>;
}

export interface EmailVerificationServiceDeps {
  verifications: EmailVerificationRepository;
  users: UserRepository;
  /** Reuses the opaque-token primitive (random 32 B + SHA-256, §5.6). */
  tokens: SessionTokens;
  email: EmailSender;
  clock: Clock;
  appBaseUrl: string;
  logger?: AppLogger;
}

/** Verification links stay valid for 7 days (portfolio-friendly window). */
const VERIFICATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export class EmailVerificationService {
  constructor(private readonly deps: EmailVerificationServiceDeps) {}

  /**
   * Issues a fresh token and emails the verification link. No-op for demo
   * accounts, already-verified users and unknown ids.
   */
  async sendForUser(userId: string): Promise<void> {
    const user = await this.deps.users.findById(userId);
    if (!user || user.isDemo || user.emailVerifiedAt) return;
    await this.deliver(user);
  }

  private async deliver(user: AuthUserRecord): Promise<void> {
    const { token, tokenHash } = this.deps.tokens.issue();
    const expiresAt = new Date(this.deps.clock.now().getTime() + VERIFICATION_TTL_MS);
    await this.deps.verifications.create({ tokenHash, userId: user.id, expiresAt });

    const link = `${this.deps.appBaseUrl}/verify-email?token=${encodeURIComponent(token)}`;
    try {
      await this.deps.email.send({
        to: user.email,
        subject: "Verifica tu correo en PujaLive",
        text: [
          `Hola ${user.name},`,
          "",
          "Confirma tu correo para recibir los avisos de inicio de las subastas",
          "a las que te inscribas en PujaLive:",
          "",
          link,
          "",
          "El enlace vence en 7 días. Si no creaste una cuenta en PujaLive, ignora este correo.",
        ].join("\n"),
      });
    } catch (err) {
      // Best effort (RF-013): registration must never fail because of email.
      this.deps.logger?.warn(
        {
          event: "email.verification_failed",
          userId: user.id,
          // Sender errors carry only a provider status — never PII (RNF-015).
          error: err instanceof Error ? err.message : "unknown",
        },
        "verification email failed",
      );
    }
  }

  /** Marks the account verified; the token is single-use. */
  async verify(token: string): Promise<void> {
    const tokenHash = this.deps.tokens.hash(token);
    const now = this.deps.clock.now();
    const row = await this.deps.verifications.findValid(tokenHash, now);
    if (!row) {
      throw new UseCaseError(ERROR_CODES.EMAIL_TOKEN_INVALID, 400);
    }
    await this.deps.verifications.markUserVerified(row.userId, now);
    await this.deps.verifications.delete(tokenHash);
  }
}
