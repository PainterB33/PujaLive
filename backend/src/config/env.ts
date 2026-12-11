import { z } from "zod";

const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value === "string" && value.trim() === "") {
    return undefined;
  }
  return value;
};

const booleanFromEnv = (defaultValue?: boolean) =>
  z.preprocess(
    (val) => {
      const normalized = emptyToUndefined(val);
      if (normalized === undefined) {
        return defaultValue;
      }
      if (typeof normalized === "boolean") {
        return normalized;
      }
      if (typeof normalized === "string") {
        const lower = normalized.trim().toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
      }
      return normalized;
    },
    z.boolean({ error: "must be 'true' or 'false'" }),
  );

const optionalBooleanFromEnv = () =>
  z.preprocess(
    emptyToUndefined,
    z
      .union([
        z.boolean(),
        z.string().transform((val, ctx) => {
          const lower = val.trim().toLowerCase();
          if (lower === "true") return true;
          if (lower === "false") return false;
          ctx.addIssue({
            code: "custom",
            message: "must be 'true' or 'false'",
          });
          return z.NEVER;
        }),
      ])
      .optional(),
  );

const intFromEnv = (defaultValue: number, min = 1, max = Number.MAX_SAFE_INTEGER) =>
  z.preprocess(
    (val) => {
      const normalized = emptyToUndefined(val);
      if (normalized === undefined) return defaultValue;
      if (typeof normalized === "number") return normalized;
      if (typeof normalized === "string" && /^-?\d+$/.test(normalized.trim())) {
        return Number(normalized.trim());
      }
      return normalized;
    },
    z
      .number({ error: "must be an integer" })
      .int("must be an integer")
      .min(min, `must be >= ${min}`)
      .max(max, `must be <= ${max}`),
  );

const postgresUrlSchema = z
  .string()
  .trim()
  .min(1, "is required")
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "postgres:" || parsed.protocol === "postgresql:";
    } catch {
      return false;
    }
  }, "must be a valid postgresql:// URL");

const httpUrlSchema = z
  .string()
  .trim()
  .min(1, "is required")
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }, "must be a valid http:// or https:// URL");

const parseOriginList = (raw: string | undefined): string[] => {
  if (!raw || raw.trim() === "") {
    return [];
  }
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
};

const rawEnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]),
    PORT: intFromEnv(3000, 1, 65535),
    TRUST_PROXY: booleanFromEnv(false),
    LOG_LEVEL: z.preprocess(
      emptyToUndefined,
      z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    ),

    DATABASE_URL: z.preprocess(emptyToUndefined, postgresUrlSchema),
    MIGRATION_DATABASE_URL: z.preprocess(emptyToUndefined, postgresUrlSchema.optional()),

    APP_BASE_URL: z.preprocess(emptyToUndefined, httpUrlSchema),
    CORS_ALLOWED_ORIGINS: z.string().optional().default(""),
    PUBLIC_API_BASE_URL: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .refine((value) => {
          if (value.startsWith("/")) return true;
          try {
            const parsed = new URL(value);
            return parsed.protocol === "http:" || parsed.protocol === "https:";
          } catch {
            return false;
          }
        }, "must start with '/' or be a valid http:// or https:// URL")
        .default("/api"),
    ),

    COOKIE_SECURE: optionalBooleanFromEnv(),
    COOKIE_SAMESITE: z.preprocess(
      emptyToUndefined,
      z.enum(["lax", "strict", "none"]).default("lax"),
    ),
    COOKIE_DOMAIN: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    SESSION_TTL_HOURS: intFromEnv(168, 1),

    PAYMENT_PROVIDER: z.preprocess(emptyToUndefined, z.enum(["stripe", "wompi", "fake"])),
    ALLOW_FAKE_PAYMENTS: booleanFromEnv(false),
    STRIPE_SECRET_KEY: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    STRIPE_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),

    EMAIL_PROVIDER: z.preprocess(emptyToUndefined, z.enum(["brevo", "console"])),
    BREVO_API_KEY: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    EMAIL_FROM: z.preprocess(emptyToUndefined, z.string().trim().email().optional()),

    PHOTO_STORAGE: z.preprocess(emptyToUndefined, z.enum(["cloudinary", "local"])),
    CLOUDINARY_URL: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .refine((value) => value.startsWith("cloudinary://"), "must start with cloudinary://")
        .optional(),
    ),
    LOCAL_UPLOAD_DIR: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),

    DEMO_MODE_ENABLED: booleanFromEnv(false),
    SWEEPER_INTERVAL_MS: intFromEnv(1000, 100),
  })
  .superRefine((data, ctx) => {
    // Validate CORS_ALLOWED_ORIGINS entries are clean origins
    const origins = parseOriginList(data.CORS_ALLOWED_ORIGINS);
    for (const origin of origins) {
      try {
        const parsed = new URL(origin);
        if (
          (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
          parsed.origin !== origin
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["CORS_ALLOWED_ORIGINS"],
            message: `invalid origin '${origin}' (must be an exact scheme://host[:port] origin without path or trailing slash)`,
          });
        }
      } catch {
        ctx.addIssue({
          code: "custom",
          path: ["CORS_ALLOWED_ORIGINS"],
          message: `invalid origin '${origin}'`,
        });
      }
    }

    // COOKIE_SECURE is mandatory in production
    if (data.NODE_ENV === "production" && data.COOKIE_SECURE === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["COOKIE_SECURE"],
        message: "is required when NODE_ENV=production",
      });
    }

    const effectiveCookieSecure = data.COOKIE_SECURE ?? false;
    if (data.COOKIE_SAMESITE === "none" && !effectiveCookieSecure) {
      ctx.addIssue({
        code: "custom",
        path: ["COOKIE_SAMESITE"],
        message: "COOKIE_SAMESITE=none requires COOKIE_SECURE=true",
      });
    }

    // Payment provider guards
    if (
      data.NODE_ENV === "production" &&
      data.PAYMENT_PROVIDER === "fake" &&
      !data.ALLOW_FAKE_PAYMENTS
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["PAYMENT_PROVIDER"],
        message: "PAYMENT_PROVIDER=fake is forbidden in production unless ALLOW_FAKE_PAYMENTS=true",
      });
    }

    if (data.PAYMENT_PROVIDER === "stripe") {
      if (!data.STRIPE_SECRET_KEY) {
        ctx.addIssue({
          code: "custom",
          path: ["STRIPE_SECRET_KEY"],
          message: "is required when PAYMENT_PROVIDER=stripe",
        });
      }
      if (!data.STRIPE_WEBHOOK_SECRET) {
        ctx.addIssue({
          code: "custom",
          path: ["STRIPE_WEBHOOK_SECRET"],
          message: "is required when PAYMENT_PROVIDER=stripe",
        });
      }
    }

    // Email provider guards
    if (data.NODE_ENV === "production" && data.EMAIL_PROVIDER === "console") {
      ctx.addIssue({
        code: "custom",
        path: ["EMAIL_PROVIDER"],
        message: "EMAIL_PROVIDER=console is forbidden in production (use brevo)",
      });
    }
    if (data.EMAIL_PROVIDER === "brevo") {
      if (!data.BREVO_API_KEY) {
        ctx.addIssue({
          code: "custom",
          path: ["BREVO_API_KEY"],
          message: "is required when EMAIL_PROVIDER=brevo",
        });
      }
      if (!data.EMAIL_FROM) {
        ctx.addIssue({
          code: "custom",
          path: ["EMAIL_FROM"],
          message: "is required when EMAIL_PROVIDER=brevo",
        });
      }
    }

    // Photo storage guards
    if (data.PHOTO_STORAGE === "cloudinary" && !data.CLOUDINARY_URL) {
      ctx.addIssue({
        code: "custom",
        path: ["CLOUDINARY_URL"],
        message: "is required when PHOTO_STORAGE=cloudinary",
      });
    }

    if (data.PHOTO_STORAGE === "local" && !data.LOCAL_UPLOAD_DIR) {
      ctx.addIssue({
        code: "custom",
        path: ["LOCAL_UPLOAD_DIR"],
        message: "is required when PHOTO_STORAGE=local",
      });
    }
  });

export interface EnvConfig {
  NODE_ENV: "development" | "test" | "production";
  PORT: number;
  TRUST_PROXY: boolean;
  LOG_LEVEL: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
  DATABASE_URL: string;
  MIGRATION_DATABASE_URL: string;
  APP_BASE_URL: string;
  APP_ORIGIN: string;
  CORS_ALLOWED_ORIGINS: string[];
  PUBLIC_API_BASE_URL: string;
  COOKIE_SECURE: boolean;
  COOKIE_SAMESITE: "lax" | "strict" | "none";
  COOKIE_DOMAIN?: string;
  SESSION_TTL_HOURS: number;
  PAYMENT_PROVIDER: "stripe" | "wompi" | "fake";
  ALLOW_FAKE_PAYMENTS: boolean;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  EMAIL_PROVIDER: "brevo" | "console";
  BREVO_API_KEY?: string;
  EMAIL_FROM?: string;
  PHOTO_STORAGE: "cloudinary" | "local";
  CLOUDINARY_URL?: string;
  LOCAL_UPLOAD_DIR?: string;
  DEMO_MODE_ENABLED: boolean;
  SWEEPER_INTERVAL_MS: number;
}

export class EnvValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvValidationError";
  }
}

export function parseEnv(raw: Record<string, string | undefined>): EnvConfig {
  const result = rawEnvSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => {
        const key = issue.path.length > 0 ? issue.path.join(".") : "ENV";
        return ` - ${key}: ${issue.message}`;
      })
      .join("\n");
    throw new EnvValidationError(`Invalid environment configuration:\n${details}`);
  }

  const data = result.data;
  const appUrl = new URL(data.APP_BASE_URL);

  return {
    NODE_ENV: data.NODE_ENV,
    PORT: data.PORT,
    TRUST_PROXY: data.TRUST_PROXY,
    LOG_LEVEL: data.LOG_LEVEL,
    DATABASE_URL: data.DATABASE_URL,
    MIGRATION_DATABASE_URL: data.MIGRATION_DATABASE_URL ?? data.DATABASE_URL,
    APP_BASE_URL: data.APP_BASE_URL.replace(/\/+$/, ""),
    APP_ORIGIN: appUrl.origin,
    CORS_ALLOWED_ORIGINS: parseOriginList(data.CORS_ALLOWED_ORIGINS),
    PUBLIC_API_BASE_URL: data.PUBLIC_API_BASE_URL,
    COOKIE_SECURE: data.COOKIE_SECURE ?? false,
    COOKIE_SAMESITE: data.COOKIE_SAMESITE,
    COOKIE_DOMAIN: data.COOKIE_DOMAIN,
    SESSION_TTL_HOURS: data.SESSION_TTL_HOURS,
    PAYMENT_PROVIDER: data.PAYMENT_PROVIDER,
    ALLOW_FAKE_PAYMENTS: data.ALLOW_FAKE_PAYMENTS,
    STRIPE_SECRET_KEY: data.STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: data.STRIPE_WEBHOOK_SECRET,
    EMAIL_PROVIDER: data.EMAIL_PROVIDER,
    BREVO_API_KEY: data.BREVO_API_KEY,
    EMAIL_FROM: data.EMAIL_FROM,
    PHOTO_STORAGE: data.PHOTO_STORAGE,
    CLOUDINARY_URL: data.CLOUDINARY_URL,
    LOCAL_UPLOAD_DIR: data.LOCAL_UPLOAD_DIR,
    DEMO_MODE_ENABLED: data.DEMO_MODE_ENABLED,
    SWEEPER_INTERVAL_MS: data.SWEEPER_INTERVAL_MS,
  };
}

export function loadEnv(): EnvConfig {
  return parseEnv(process.env);
}
