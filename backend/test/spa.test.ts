import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

describe("SPA static hosting", () => {
  const created: string[] = [];

  afterEach(async () => {
    await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("serves index.html, assets, and falls back outside /api", async () => {
    const spaRoot = await mkdtemp(path.join(os.tmpdir(), "pujalive-spa-"));
    created.push(spaRoot);
    await writeFile(path.join(spaRoot, "index.html"), "<!doctype html><title>PujaLive</title>");
    await writeFile(path.join(spaRoot, "asset.txt"), "ok");

    const app = await buildApp({ env: parseEnv(BASE_TEST_ENV), spaRoot });

    const index = await app.inject({ method: "GET", url: "/" });
    expect(index.statusCode).toBe(200);
    expect(index.body).toContain("PujaLive");

    const asset = await app.inject({ method: "GET", url: "/asset.txt" });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe("ok");

    const clientRoute = await app.inject({ method: "GET", url: "/auctions/1" });
    expect(clientRoute.statusCode).toBe(200);
    expect(clientRoute.body).toContain("PujaLive");

    const config = await app.inject({ method: "GET", url: "/config.json" });
    expect(config.statusCode).toBe(200);
    expect(config.json()).toEqual({ apiBaseUrl: "/api" });

    const health = await app.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);

    const missingApi = await app.inject({ method: "GET", url: "/api/missing" });
    expect(missingApi.statusCode).toBe(404);
    expect(missingApi.json()).toEqual({ error: { code: "NOT_FOUND" } });

    await app.close();
  });
});
