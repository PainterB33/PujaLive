import type { FastifyInstance } from "fastify";
import { AuctionService } from "./application/auctions.js";
import { AuthService } from "./application/auth.js";
import { BidService } from "./application/bids.js";
import { DemoBotService } from "./application/demo-bots.js";
import { PaymentService } from "./application/payments.js";
import type { AppLogger } from "./application/ports.js";
import { RegistrationService } from "./application/registrations.js";
import { AuctionNoticeService } from "./application/auction-notices.js";
import { StateSweeper } from "./application/sweeper.js";
import { EmailVerificationService } from "./application/verification.js";
import { EnvValidationError, loadEnv } from "./config/env.js";
import { SystemClock } from "./infrastructure/clock/system-clock.js";
import { createAuctionNoticeRepository } from "./infrastructure/db/auction-notice-repository.js";
import { createAuctionRepository } from "./infrastructure/db/auction-repository.js";
import { createBidRepository } from "./infrastructure/db/bid-repository.js";
import { createDb } from "./infrastructure/db/client.js";
import { createEmailVerificationRepository } from "./infrastructure/db/email-verification-repository.js";
import { runMigrations } from "./infrastructure/db/migrate.js";
import { createPaymentRepository } from "./infrastructure/db/payment-repository.js";
import { createRegistrationRepository } from "./infrastructure/db/registration-repository.js";
import { createSessionRepository } from "./infrastructure/db/session-repository.js";
import { createSweepRepository } from "./infrastructure/db/sweeper-repository.js";
import { createUserRepository } from "./infrastructure/db/user-repository.js";
import { buildApp } from "./infrastructure/http/app.js";
import { createPaymentGateway } from "./infrastructure/payments/payment-gateway.js";
import { createEmailSender } from "./infrastructure/email/email-sender.js";
import { FakePaymentGateway } from "./infrastructure/payments/fake-payment-gateway.js";
import { createPhotoStorage } from "./infrastructure/photos/photo-storage.js";
import { CryptoRandomSource } from "./infrastructure/security/crypto-random.js";
import { Argon2PasswordHasher } from "./infrastructure/security/password-hasher.js";
import { CryptoSessionTokens } from "./infrastructure/security/session-tokens.js";
import { SseHub } from "./infrastructure/sse/sse-hub.js";

async function start(): Promise<void> {
  let env;
  try {
    env = loadEnv();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  await runMigrations(env.MIGRATION_DATABASE_URL);
  const db = createDb(env.DATABASE_URL);

  const auth = new AuthService({
    users: createUserRepository(db.db),
    sessions: createSessionRepository(db.db),
    passwords: new Argon2PasswordHasher(),
    tokens: new CryptoSessionTokens(),
    clock: new SystemClock(),
    random: new CryptoRandomSource(),
    sessionTtlMs: env.SESSION_TTL_HOURS * 60 * 60 * 1000,
    demoModeEnabled: env.DEMO_MODE_ENABLED,
  });

  const clock = new SystemClock();
  const auctions = new AuctionService({
    auctions: createAuctionRepository(db.db),
    clock,
  });

  // In-memory SSE hub (§5.3): shared by bids, sweeper and the stream route.
  const events = new SseHub();

  // The sweeper's first pass runs before `buildApp` resolves, so its logger
  // cannot close over `app` yet. Buffer to console until the app is ready.
  const logTarget: { app?: FastifyInstance } = {};
  const appLogger: AppLogger = {
    info: (fields, message) =>
      logTarget.app ? logTarget.app.log.info(fields, message) : console.info(message, fields),
    warn: (fields, message) =>
      logTarget.app ? logTarget.app.log.warn(fields, message) : console.warn(message, fields),
    error: (fields, message) =>
      logTarget.app ? logTarget.app.log.error(fields, message) : console.error(message, fields),
  };

  // §5.2: one pass at boot (catches up after sleep/restart) + interval sweeps.
  const sweeper = new StateSweeper({
    sweeps: createSweepRepository(db.db),
    clock,
    events,
    paymentProvider: env.PAYMENT_PROVIDER,
    logger: appLogger,
  });
  const stopSweeper = sweeper.start(env.SWEEPER_INTERVAL_MS);

  const bids = new BidService({
    bids: createBidRepository(db.db),
    clock,
    events,
    paymentProvider: env.PAYMENT_PROVIDER,
    logger: appLogger,
  });

  const registrations = new RegistrationService({
    registrations: createRegistrationRepository(db.db),
    auctions: createAuctionRepository(db.db),
    clock,
  });

  // RF-013: transactional email (Brevo in the cloud, console locally).
  const emailSender = createEmailSender(env);
  const verification = new EmailVerificationService({
    verifications: createEmailVerificationRepository(db.db),
    users: createUserRepository(db.db),
    tokens: new CryptoSessionTokens(),
    email: emailSender,
    clock,
    appBaseUrl: env.APP_BASE_URL,
    logger: appLogger,
  });

  // RF-013: one start-notice email per verified registrant, best effort.
  // Runs on its own 60 s cadence — independent of the 1 s state sweeper.
  const auctionNotices = new AuctionNoticeService({
    notices: createAuctionNoticeRepository(db.db),
    email: emailSender,
    clock,
    appBaseUrl: env.APP_BASE_URL,
    logger: appLogger,
  });
  const stopNotices = auctionNotices.start(60_000);

  // RF-014: demo bidders ride the same PlaceBid path as humans.
  const demoBots = new DemoBotService({
    users: createUserRepository(db.db),
    auctions: createAuctionRepository(db.db),
    bids,
    clock,
    random: new CryptoRandomSource(),
    logger: appLogger,
  });

  const paymentGateway = createPaymentGateway(env, appLogger);
  const payments = new PaymentService({
    payments: createPaymentRepository(db.db),
    gateway: paymentGateway,
    provider: env.PAYMENT_PROVIDER,
    appBaseUrl: env.APP_BASE_URL,
    clock,
    logger: appLogger,
  });

  const app = await buildApp({
    env,
    checkDb: db.checkHealth,
    onClose: db.close,
    auth,
    verification,
    auctions: { service: auctions, bids, photoStorage: createPhotoStorage(env) },
    payments: {
      service: payments,
      fakeGateway: paymentGateway instanceof FakePaymentGateway ? paymentGateway : undefined,
    },
    registrations,
    demoBots,
    sseHub: events,
  });
  logTarget.app = app;

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "Shutting down gracefully");
    stopSweeper();
    stopNotices();
    demoBots.stopAll();
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, "Error during graceful shutdown");
      process.exit(1);
    }
  };

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });

  try {
    await app.listen({ port: env.PORT, host: "0.0.0.0" });
  } catch (error) {
    await app.close();
    throw error;
  }
}

start().catch((error) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});
