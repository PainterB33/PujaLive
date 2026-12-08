import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const { Client } = pg;

/** Fixed advisory lock key to serialize concurrent startup migrations across instances. */
const MIGRATION_ADVISORY_LOCK_KEY = 847291034;

export function resolveDefaultMigrationsFolder(): string {
  return path.resolve(import.meta.dirname, "../../../drizzle");
}

export async function runMigrations(
  migrationDatabaseUrl: string,
  migrationsFolder = resolveDefaultMigrationsFolder(),
): Promise<void> {
  const client = new Client({
    connectionString: migrationDatabaseUrl,
  });

  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_ADVISORY_LOCK_KEY]);
    try {
      const db = drizzle(client);
      await migrate(db, { migrationsFolder });
    } finally {
      await client
        .query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_KEY])
        .catch(() => undefined);
    }
  } finally {
    await client.end();
  }
}
