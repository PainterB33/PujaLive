import { describe, expect, it } from "vitest";
import { parseEnv } from "../src/config/env.js";
import { buildApp } from "../src/infrastructure/http/app.js";

const BASE_TEST_ENV = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/pujalive_test",
  APP_BASE_URL: "http://localhost:3000",
  PAYMENT_PROVIDER: "fake",
  EMAIL_PROVIDER: "console",
  PHOTO_STORAGE: "local",
  LOCAL_UPLOAD_DIR: "./uploads",
};

describe("Backend core endpoints", () => {
  it("GET /config.json returns configured apiBaseUrl", async () => {
    const env = parseEnv(BASE_TEST_ENV);
    const app = await buildApp({ env });

    const res = await app.inject({ method: "GET", url: "/config.json" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ apiBaseUrl: "/api" });

    await app.close();
  });

  it("GET /api/health reports db status without sensitive fields", async () => {
    const env = parseEnv(BASE_TEST_ENV);
    const app = await buildApp({ env, checkDb: () => Promise.resolve(true) });

    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ status: string; db: string; time: string }>();
    expect(body.status).toBe("ok");
    expect(body.db).toBe("up");
    expect(Number.isNaN(Date.parse(body.time))).toBe(false);

    await app.close();
  });
});
