import { describe, expect, it } from "vitest";
import { EnvValidationError, parseEnv } from "../src/config/env.js";

const BASE_TEST_ENV = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/pujalive_test",
  APP_BASE_URL: "http://localhost:3000",
  PAYMENT_PROVIDER: "fake",
  EMAIL_PROVIDER: "console",
  PHOTO_STORAGE: "local",
  LOCAL_UPLOAD_DIR: "./uploads",
};

describe("Environment validation", () => {
  it("parses a minimal valid environment", () => {
    const env = parseEnv(BASE_TEST_ENV);
    expect(env.DATABASE_URL).toBe(BASE_TEST_ENV.DATABASE_URL);
    expect(env.PORT).toBe(3000);
    expect(env.COOKIE_SAMESITE).toBe("lax");
    expect(env.CORS_ALLOWED_ORIGINS).toEqual([]);
  });

  it.each(["DATABASE_URL", "APP_BASE_URL", "PAYMENT_PROVIDER", "EMAIL_PROVIDER"])(
    "fails with a clear message when %s is missing",
    (key) => {
      const raw = { ...BASE_TEST_ENV } as Record<string, string>;
      delete raw[key];

      expect(() => parseEnv(raw)).toThrow(EnvValidationError);
      try {
        parseEnv(raw);
      } catch (error) {
        expect(error).toBeInstanceOf(EnvValidationError);
        expect((error as Error).message).toContain("Invalid environment configuration");
        expect((error as Error).message).toContain(key);
      }
    },
  );

  it("rejects COOKIE_SAMESITE=none without COOKIE_SECURE=true", () => {
    expect(() =>
      parseEnv({ ...BASE_TEST_ENV, COOKIE_SAMESITE: "none", COOKIE_SECURE: "false" }),
    ).toThrow(/COOKIE_SAMESITE=none requires COOKIE_SECURE=true/);
  });

  it("accepts COOKIE_SAMESITE=none when COOKIE_SECURE=true", () => {
    const env = parseEnv({
      ...BASE_TEST_ENV,
      COOKIE_SAMESITE: "none",
      COOKIE_SECURE: "true",
    });
    expect(env.COOKIE_SAMESITE).toBe("none");
    expect(env.COOKIE_SECURE).toBe(true);
  });

  it("requires COOKIE_SECURE in production", () => {
    expect(() =>
      parseEnv({ ...BASE_TEST_ENV, NODE_ENV: "production", PAYMENT_PROVIDER: "stripe" }),
    ).toThrow(/COOKIE_SECURE/);
  });

  it("forbids EMAIL_PROVIDER=console in production", () => {
    expect(() =>
      parseEnv({
        ...BASE_TEST_ENV,
        NODE_ENV: "production",
        PAYMENT_PROVIDER: "stripe",
        STRIPE_SECRET_KEY: "sk_test_x",
        STRIPE_WEBHOOK_SECRET: "whsec_x",
        COOKIE_SECURE: "true",
      }),
    ).toThrow(/EMAIL_PROVIDER=console is forbidden in production/);
  });

  it("rejects malformed CORS origins", () => {
    expect(() =>
      parseEnv({ ...BASE_TEST_ENV, CORS_ALLOWED_ORIGINS: "https://app.example.com/path" }),
    ).toThrow(/CORS_ALLOWED_ORIGINS/);

    expect(() => parseEnv({ ...BASE_TEST_ENV, CORS_ALLOWED_ORIGINS: "notaurl" })).toThrow(
      /CORS_ALLOWED_ORIGINS/,
    );
  });

  it("parses a comma-separated CORS origin list", () => {
    const env = parseEnv({
      ...BASE_TEST_ENV,
      CORS_ALLOWED_ORIGINS: "https://app.example.com, http://localhost:4200",
    });
    expect(env.CORS_ALLOWED_ORIGINS).toEqual(["https://app.example.com", "http://localhost:4200"]);
  });
});
