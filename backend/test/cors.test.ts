import { describe, expect, it } from "vitest";
import { parseEnv } from "../src/config/env.js";
import { buildApp } from "../src/infrastructure/http/app.js";

const ALLOWED_ORIGIN = "https://app.pujalive.example";
const BLOCKED_ORIGIN = "https://evil.example";

const BASE_TEST_ENV = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/pujalive_test",
  APP_BASE_URL: "http://localhost:3000",
  CORS_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
  PAYMENT_PROVIDER: "fake",
  EMAIL_PROVIDER: "console",
  PHOTO_STORAGE: "local",
  LOCAL_UPLOAD_DIR: "./uploads",
};

describe("CORS policy", () => {
  it("reflects the allowed origin with credentials on simple requests", async () => {
    const app = await buildApp({ env: parseEnv(BASE_TEST_ENV) });

    const res = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { origin: ALLOWED_ORIGIN },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe(ALLOWED_ORIGIN);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");

    await app.close();
  });

  it("does not emit CORS headers for a non-whitelisted origin", async () => {
    const app = await buildApp({ env: parseEnv(BASE_TEST_ENV) });

    const res = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { origin: BLOCKED_ORIGIN },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();

    await app.close();
  });

  it("answers preflight for an allowed origin", async () => {
    const app = await buildApp({ env: parseEnv(BASE_TEST_ENV) });

    const res = await app.inject({
      method: "OPTIONS",
      url: "/api/health",
      headers: {
        origin: ALLOWED_ORIGIN,
        "access-control-request-method": "GET",
      },
    });

    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(ALLOWED_ORIGIN);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");

    await app.close();
  });

  it("rejects preflight for a non-whitelisted origin", async () => {
    const app = await buildApp({ env: parseEnv(BASE_TEST_ENV) });

    const res = await app.inject({
      method: "OPTIONS",
      url: "/api/health",
      headers: {
        origin: BLOCKED_ORIGIN,
        "access-control-request-method": "GET",
      },
    });

    expect(res.headers["access-control-allow-origin"]).toBeUndefined();

    await app.close();
  });

  it("blocks mutating requests whose Origin is not whitelisted", async () => {
    const app = await buildApp({ env: parseEnv(BASE_TEST_ENV) });

    app.post("/api/__test_mutation", () => ({ ok: true }));

    const blocked = await app.inject({
      method: "POST",
      url: "/api/__test_mutation",
      headers: { origin: BLOCKED_ORIGIN },
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toEqual({ error: { code: "FORBIDDEN_ORIGIN" } });

    const allowed = await app.inject({
      method: "POST",
      url: "/api/__test_mutation",
      headers: { origin: ALLOWED_ORIGIN },
    });
    expect(allowed.statusCode).toBe(200);

    await app.close();
  });
});
