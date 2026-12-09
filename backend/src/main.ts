import { AuctionService } from "./application/auctions.js";
import { AuthService } from "./application/auth.js";
import { EnvValidationError, loadEnv } from "./config/env.js";
import { SystemClock } from "./infrastructure/clock/system-clock.js";
import { createAuctionRepository } from "./infrastructure/db/auction-repository.js";
import { createDb } from "./infrastructure/db/client.js";
import { runMigrations } from "./infrastructure/db/migrate.js";
import { createSessionRepository } from "./infrastructure/db/session-repository.js";
import { createUserRepository } from "./infrastructure/db/user-repository.js";
import { buildApp } from "./infrastructure/http/app.js";
import { createPhotoStorage } from "./infrastructure/photos/photo-storage.js";
import { CryptoRandomSource } from "./infrastructure/security/crypto-random.js";
import { Argon2PasswordHasher } from "./infrastructure/security/password-hasher.js";
import { CryptoSessionTokens } from "./infrastructure/security/session-tokens.js";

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

  const app = await buildApp({
    env,
    checkDb: db.checkHealth,
    onClose: db.close,
    auth,
    auctions: { service: auctions, photoStorage: createPhotoStorage(env) },
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "Shutting down gracefully");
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
