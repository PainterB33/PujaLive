import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import fastifyStatic from "@fastify/static";
import {
  serializerCompiler,
  validatorCompiler,
  hasZodFastifySchemaValidationErrors,
} from "fastify-type-provider-zod";
import type { AuctionService } from "../../application/auctions.js";
import type { AuthService } from "../../application/auth.js";
import type { BidService } from "../../application/bids.js";
import type { DemoBotService } from "../../application/demo-bots.js";
import type { PaymentService } from "../../application/payments.js";
import type { RegistrationService } from "../../application/registrations.js";
import type { EmailVerificationService } from "../../application/verification.js";
import { UseCaseError } from "../../application/errors.js";
import type { PhotoStorage } from "../../application/ports.js";
import type { EnvConfig } from "../../config/env.js";
import { ERROR_CODES, isErrorCode } from "../../domain/errors.js";
import type { SseHub } from "../sse/sse-hub.js";
import type { FakePaymentGateway } from "../payments/fake-payment-gateway.js";
import { registerAuctionRoutes } from "./auction-routes.js";
import { registerAuctionStreamRoutes } from "./auction-stream-routes.js";
import { registerAuthRoutes } from "./auth-routes.js";
import { registerDemoRoutes } from "./demo-routes.js";
import { registerPaymentRoutes } from "./payment-routes.js";
import { registerRateLimit } from "./rate-limit.js";
import { registerRegistrationRoutes } from "./registration-routes.js";
import { createOriginCheckHook } from "./origin-check.js";

export interface AppDependencies {
  env: EnvConfig;
  checkDb?: () => Promise<boolean>;
  onClose?: () => Promise<void>;
  /** In-memory SSE hub; required to expose /api/auctions/:id/stream. */
  sseHub?: SseHub;
  sseHeartbeatMs?: number;
  /** Directory containing the built Angular app. Defaults to `<app>/public` next to `dist`. */
  spaRoot?: string;
  /** Auth use-case service; when provided, /api/auth/* routes are registered. */
  auth?: AuthService;
  /** RF-013 email verification; requires `auth`. */
  verification?: EmailVerificationService;
  /** Auction + bid use cases and photo storage; requires `auth` for session checks. */
  auctions?: { service: AuctionService; bids: BidService; photoStorage: PhotoStorage };
  /** Payment use case (§5.4); requires `auth` for the winner-only pay route. */
  payments?: { service: PaymentService; fakeGateway?: FakePaymentGateway };
  /** Auction registrations (RF-011..RF-013); requires `auth` for session checks. */
  registrations?: RegistrationService;
  /** RF-014 demo bidders; enables POST /api/demo/auctions/:id/bots. */
  demoBots?: DemoBotService;
}

/** Compiled layout is `<app>/dist/infrastructure/http`; the SPA lives at `<app>/public`. */
export function resolveDefaultSpaRoot(): string {
  return path.resolve(import.meta.dirname, "../../../public");
}

function resolvePublicApiOrigin(publicApiBaseUrl: string): string | null {
  if (!publicApiBaseUrl.startsWith("http://") && !publicApiBaseUrl.startsWith("https://")) {
    return null;
  }
  try {
    return new URL(publicApiBaseUrl).origin;
  } catch {
    return null;
  }
}

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const { env } = deps;

  const app = Fastify({
    trustProxy: env.TRUST_PROXY,
    logger: {
      level: env.LOG_LEVEL,
      redact: [
        "req.headers.authorization",
        "req.headers.cookie",
        "*.password",
        "*.token",
        "*.email",
      ],
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const connectSrc = ["'self'", ...env.CORS_ALLOWED_ORIGINS];
  const publicApiOrigin = resolvePublicApiOrigin(env.PUBLIC_API_BASE_URL);
  if (publicApiOrigin && !connectSrc.includes(publicApiOrigin)) {
    connectSrc.push(publicApiOrigin);
  }

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:", "https://res.cloudinary.com"],
        connectSrc,
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
  });

  const allowedCorsOrigins = new Set(env.CORS_ALLOWED_ORIGINS);
  await app.register(cors, {
    credentials: true,
    origin(origin, cb) {
      if (!origin) {
        cb(null, false);
        return;
      }
      cb(null, allowedCorsOrigins.has(origin));
    },
  });

  await app.register(cookie);

  app.addHook("onRequest", createOriginCheckHook(env));

  await registerRateLimit(app);

  if (deps.auth) {
    registerAuthRoutes(app, { auth: deps.auth, env, verification: deps.verification });
  }

  if (deps.auth && deps.auctions) {
    await registerAuctionRoutes(app, {
      auctions: deps.auctions.service,
      bids: deps.auctions.bids,
      auth: deps.auth,
      photoStorage: deps.auctions.photoStorage,
    });
    registerDemoRoutes(app, {
      auth: deps.auth,
      auctions: deps.auctions.service,
      photoStorage: deps.auctions.photoStorage,
      env,
      demoBots: deps.demoBots,
    });
  }

  if (deps.auth && deps.registrations) {
    registerRegistrationRoutes(app, {
      registrations: deps.registrations,
      auth: deps.auth,
    });
  }

  if (deps.auth && deps.payments) {
    await registerPaymentRoutes(app, {
      payments: deps.payments.service,
      auth: deps.auth,
      fakeGateway: deps.payments.fakeGateway,
    });
  }

  if (deps.auctions && deps.sseHub) {
    registerAuctionStreamRoutes(app, {
      auctions: deps.auctions.service,
      hub: deps.sseHub,
      heartbeatMs: deps.sseHeartbeatMs,
    });
  }

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof UseCaseError) {
      void reply.code(error.statusCode).send({
        error: {
          code: error.code,
          ...(error.field ? { field: error.field } : {}),
          ...(error.params ? { params: error.params } : {}),
        },
      });
      return;
    }

    if (hasZodFastifySchemaValidationErrors(error)) {
      const firstIssue = error.validation[0];
      const field = firstIssue?.instancePath?.replace(/^\//, "");
      void reply.code(400).send({
        error: {
          code: ERROR_CODES.VALIDATION_ERROR,
          ...(field ? { field } : {}),
        },
      });
      return;
    }

    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 500) {
      request.log.error({ err: error }, "Unhandled server error");
      void reply.code(500).send({
        error: { code: ERROR_CODES.INTERNAL_ERROR },
      });
      return;
    }

    // Errors carrying a domain code (e.g. rate limit) keep their code.
    if (isErrorCode(error.code)) {
      void reply.code(statusCode).send({ error: { code: error.code } });
      return;
    }

    void reply.code(statusCode).send({
      error: { code: ERROR_CODES.VALIDATION_ERROR },
    });
  });

  app.get("/config.json", () => {
    return {
      apiBaseUrl: env.PUBLIC_API_BASE_URL,
    };
  });

  app.get("/api/health", async () => {
    let dbUp = false;
    if (deps.checkDb) {
      try {
        dbUp = await deps.checkDb();
      } catch {
        dbUp = false;
      }
    }

    return {
      status: dbUp ? "ok" : "degraded",
      db: dbUp ? "up" : "down",
      time: new Date().toISOString(),
    };
  });

  registerLocalUploads(app, env);

  await registerSpa(app, deps.spaRoot ?? resolveDefaultSpaRoot());

  app.addHook("onClose", async () => {
    if (deps.onClose) {
      await deps.onClose();
    }
  });

  return app;
}

/**
 * Serves locally stored auction photos at /uploads/<file> (§5.5). Only
 * registered when PHOTO_STORAGE=local; production uses Cloudinary URLs.
 */
function registerLocalUploads(app: FastifyInstance, env: EnvConfig): void {
  if (env.PHOTO_STORAGE !== "local" || !env.LOCAL_UPLOAD_DIR) return;
  const dir = env.LOCAL_UPLOAD_DIR;

  app.get("/uploads/:file", async (request, reply) => {
    const { file } = request.params as { file: string };
    // Only flat .webp names written by LocalPhotoStorage are served.
    if (!/^[\w-]+\.webp$/.test(file)) {
      return reply.code(404).send({ error: { code: ERROR_CODES.NOT_FOUND } });
    }
    try {
      const data = await readFile(path.join(dir, file));
      return reply.type("image/webp").send(data);
    } catch {
      return reply.code(404).send({ error: { code: ERROR_CODES.NOT_FOUND } });
    }
  });
}

async function registerSpa(app: FastifyInstance, spaRoot: string): Promise<void> {
  if (!existsSync(path.join(spaRoot, "index.html"))) {
    return;
  }

  await app.register(fastifyStatic, {
    root: spaRoot,
    prefix: "/",
  });

  app.setNotFoundHandler((request, reply) => {
    const urlPath = request.url.split("?")[0] ?? request.url;
    const isRead = request.method === "GET" || request.method === "HEAD";
    if (!isRead || urlPath.startsWith("/api")) {
      return reply.code(404).send({ error: { code: ERROR_CODES.NOT_FOUND } });
    }
    return reply.sendFile("index.html");
  });
}
