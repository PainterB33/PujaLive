import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

const { Pool } = pg;

export function createDb(databaseUrl: string) {
  const pool = new Pool({
    connectionString: databaseUrl,
  });

  pool.on("error", (err) => {
    console.error("Unexpected PostgreSQL pool error:", err);
  });

  const db = drizzle(pool, { schema });

  async function checkHealth(): Promise<boolean> {
    try {
      await pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async function close(): Promise<void> {
    await pool.end();
  }

  return {
    pool,
    db,
    checkHealth,
    close,
  };
}

export type DbConnection = ReturnType<typeof createDb>;
export type DbInstance = DbConnection["db"];
