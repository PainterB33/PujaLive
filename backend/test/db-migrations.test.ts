import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { parseEnv } from "../src/config/env.js";
import { createDb } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { users } from "../src/infrastructure/db/schema.js";
import { buildApp } from "../src/infrastructure/http/app.js";

describe("Database migrations and Postgres connectivity", () => {
  let container: StartedPostgreSqlContainer;
  let connectionUri: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    connectionUri = container.getConnectionUri();
  }, 60_000);

  afterAll(async () => {
    if (container) {
      await container.stop();
    }
  });

  it("applies migrations from an empty database and serializes concurrent runs", async () => {
    await Promise.all([runMigrations(connectionUri), runMigrations(connectionUri)]);

    const conn = createDb(connectionUri);
    try {
      expect(await conn.checkHealth()).toBe(true);

      const [inserted] = await conn.db
        .insert(users)
        .values({
          name: "Thomas",
          alias: "thomas-1001",
          email: "thomas@example.com",
          passwordHash: null,
          isDemo: true,
        })
        .returning();

      expect(inserted?.email).toBe("thomas@example.com");
      expect(inserted?.isDemo).toBe(true);

      // Uppercase email violates users_email_lowercase_check
      await expect(
        conn.db.insert(users).values({
          name: "Upper",
          alias: "upper-1002",
          email: "UPPER@example.com",
        }),
      ).rejects.toThrow();

      // Duplicate alias violates users_alias_unique
      await expect(
        conn.db.insert(users).values({
          name: "DupAlias",
          alias: "thomas-1001",
          email: "other@example.com",
        }),
      ).rejects.toThrow();
    } finally {
      await conn.close();
    }
  });

  it("wires GET /api/health to real Postgres via buildApp", async () => {
    const env = parseEnv({
      NODE_ENV: "test",
      DATABASE_URL: connectionUri,
      APP_BASE_URL: "http://localhost:3000",
      PAYMENT_PROVIDER: "fake",
      EMAIL_PROVIDER: "console",
      PHOTO_STORAGE: "local",
      LOCAL_UPLOAD_DIR: "./uploads",
    });

    const dbConn = createDb(env.DATABASE_URL);
    const app = await buildApp({
      env,
      checkDb: dbConn.checkHealth,
      onClose: dbConn.close,
    });

    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ status: string; db: string }>().status).toBe("ok");
    expect(res.json<{ status: string; db: string }>().db).toBe("up");

    await app.close();
  });
});
