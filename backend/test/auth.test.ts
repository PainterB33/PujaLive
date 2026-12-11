import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { AuthService } from "../src/application/auth.js";
import { parseEnv, type EnvConfig } from "../src/config/env.js";
import { SystemClock } from "../src/infrastructure/clock/system-clock.js";
import { createDb, type DbConnection } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createSessionRepository } from "../src/infrastructure/db/session-repository.js";
import { createUserRepository } from "../src/infrastructure/db/user-repository.js";
import { users } from "../src/infrastructure/db/schema.js";
import { buildApp } from "../src/infrastructure/http/app.js";
import { SESSION_COOKIE_NAME } from "../src/infrastructure/http/cookies.js";
import { CryptoRandomSource } from "../src/infrastructure/security/crypto-random.js";
import { Argon2PasswordHasher } from "../src/infrastructure/security/password-hasher.js";
import { CryptoSessionTokens } from "../src/infrastructure/security/session-tokens.js";

const BASE_ENV = {
  NODE_ENV: "test",
  DATABASE_URL: "",
  APP_BASE_URL: "http://localhost:3000",
  PAYMENT_PROVIDER: "fake",
  EMAIL_PROVIDER: "console",
  PHOTO_STORAGE: "local",
  LOCAL_UPLOAD_DIR: "./uploads",
};

function buildAuthService(db: DbConnection["db"], env: EnvConfig, demoModeEnabled: boolean) {
  return new AuthService({
    users: createUserRepository(db),
    sessions: createSessionRepository(db),
    passwords: new Argon2PasswordHasher(),
    tokens: new CryptoSessionTokens(),
    clock: new SystemClock(),
    random: new CryptoRandomSource(),
    sessionTtlMs: env.SESSION_TTL_HOURS * 60 * 60 * 1000,
    demoModeEnabled,
  });
}

function sessionCookieOf(res: { cookies: { name: string; value: string }[] }): string {
  const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE_NAME);
  if (!cookie) throw new Error("session cookie not set");
  return `${SESSION_COOKIE_NAME}=${cookie.value}`;
}

describe("Auth (RF-001, §5.6)", () => {
  let container: StartedPostgreSqlContainer;
  let conn: DbConnection;
  let env: EnvConfig;
  let app: FastifyInstance;
  let demoApp: FastifyInstance;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    const uri = container.getConnectionUri();
    await runMigrations(uri);
    conn = createDb(uri);
    env = parseEnv({ ...BASE_ENV, DATABASE_URL: uri });
    app = await buildApp({
      env,
      checkDb: conn.checkHealth,
      auth: buildAuthService(conn.db, env, false),
    });
    demoApp = await buildApp({
      env,
      checkDb: conn.checkHealth,
      auth: buildAuthService(conn.db, env, true),
    });
  }, 90_000);

  afterAll(async () => {
    await app.close();
    await demoApp.close();
    await conn.close();
    await container.stop();
  });

  it("registers a user, sets an HttpOnly session cookie and serves /me", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name: "Ana Torres", email: "Ana@Example.com", password: "password123" },
    });

    expect(res.statusCode).toBe(201);
    const setCookie = res.headers["set-cookie"];
    expect(String(setCookie)).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(String(setCookie).toLowerCase()).toContain("httponly");

    const body = res.json<{
      user: { id: string; alias: string; email: string; isDemo: boolean };
    }>();
    expect(body.user.email).toBe("ana@example.com"); // normalized to lowercase
    expect(body.user.alias).toMatch(/^ana-torres-\d{4}$/);
    expect(body.user.isDemo).toBe(false);

    const cookie = sessionCookieOf(res);
    const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json<{ user: { id: string } }>().user.id).toBe(body.user.id);
  });

  it("rejects a duplicate email with EMAIL_ALREADY_REGISTERED", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name: "Otra Ana", email: "ana@example.com", password: "password123" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: { code: string; field?: string } }>().error).toMatchObject({
      code: "EMAIL_ALREADY_REGISTERED",
      field: "email",
    });
  });

  it("rejects invalid registration payloads with field errors", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name: "X", email: "bad", password: "123" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string } }>().error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects wrong password and unknown email with the same INVALID_CREDENTIALS", async () => {
    const wrongPassword = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "ana@example.com", password: "wrong-password" },
    });
    expect(wrongPassword.statusCode).toBe(401);
    expect(wrongPassword.json<{ error: { code: string } }>().error.code).toBe(
      "INVALID_CREDENTIALS",
    );

    const unknown = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "nobody@example.com", password: "password123" },
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json<{ error: { code: string } }>().error.code).toBe("INVALID_CREDENTIALS");
  });

  it("logs in with correct credentials and logs out invalidating the session", async () => {
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "ana@example.com", password: "password123" },
    });
    expect(login.statusCode).toBe(200);
    const cookie = sessionCookieOf(login);

    const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);

    const logout = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { cookie },
    });
    expect(logout.statusCode).toBe(204);

    const meAfter = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
    expect(meAfter.statusCode).toBe(401);
  });

  it("returns 401 on /me without a session cookie", async () => {
    const res = await app.inject({ method: "GET", url: "/api/auth/me" });
    expect(res.statusCode).toBe(401);
    expect(res.json<{ error: { code: string } }>().error.code).toBe("UNAUTHORIZED");
  });

  it("rejects /auth/demo when DEMO_MODE_ENABLED=false", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/demo" });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: { code: string } }>().error.code).toBe("DEMO_MODE_DISABLED");
  });

  it("enters demo mode with a seeded demo account when enabled", async () => {
    await conn.db.insert(users).values({
      name: "Demo Seller",
      alias: "demo-seller-3001",
      email: "demo@example.com",
      passwordHash: null,
      isDemo: true,
    });

    const res = await demoApp.inject({ method: "POST", url: "/api/auth/demo" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ user: { alias: string; isDemo: boolean; email: string } }>();
    expect(body.user.isDemo).toBe(true);
    expect(body.user.email).toBe("demo@example.com");

    const me = await demoApp.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: sessionCookieOf(res) },
    });
    expect(me.statusCode).toBe(200);
  });

  it("creates a demo account on the fly when no demo user exists", async () => {
    await conn.db.delete(users).where(eq(users.isDemo, true));

    const res = await demoApp.inject({ method: "POST", url: "/api/auth/demo" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ user: { isDemo: boolean; email: string } }>();
    expect(body.user.isDemo).toBe(true);
    expect(body.user.email).toBe("demo-guest@pujalive.local");

    // A second guest login reuses the account instead of creating another.
    const again = await demoApp.inject({ method: "POST", url: "/api/auth/demo" });
    expect(again.statusCode).toBe(200);
    const demoUsers = await conn.db.select().from(users).where(eq(users.isDemo, true));
    expect(demoUsers).toHaveLength(1);
  });

  it("rate-limits credential endpoints per IP+email", async () => {
    // 10 attempts allowed, the 11th within the window is rejected.
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "ratelimit@example.com", password: "wrong" },
      });
      expect(res.statusCode).toBe(401);
    }
    const blocked = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "ratelimit@example.com", password: "wrong" },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json<{ error: { code: string } }>().error.code).toBe("RATE_LIMIT_EXCEEDED");

    // A different email on the same IP is not affected.
    const other = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "other@example.com", password: "wrong" },
    });
    expect(other.statusCode).toBe(401);
  });
});
