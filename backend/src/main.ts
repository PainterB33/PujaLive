import { EnvValidationError, loadEnv } from "./config/env.js";
import { createDb } from "./infrastructure/db/client.js";
import { runMigrations } from "./infrastructure/db/migrate.js";
import { buildApp } from "./infrastructure/http/app.js";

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

  const app = await buildApp({
    env,
    checkDb: db.checkHealth,
    onClose: db.close,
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
