import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import {
  serializerCompiler,
  validatorCompiler,
  hasZodFastifySchemaValidationErrors,
} from "fastify-type-provider-zod";
import type { EnvConfig } from "../../config/env.js";
import { ERROR_CODES } from "../../domain/errors.js";
import { registerTemporaryHealthStream } from "./health-stream.js";
import { createOriginCheckHook } from "./origin-check.js";

export interface AppDependencies {
  env: EnvConfig;
  checkDb?: () => Promise<boolean>;
  onClose?: () => Promise<void>;
  healthStreamIntervalMs?: number;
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
        imgSrc: ["'self'", "data:", "https://res.cloudinary.com"],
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

  app.setErrorHandler((error: FastifyError, request, reply) => {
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

  registerTemporaryHealthStream(app, deps.healthStreamIntervalMs);

  app.addHook("onClose", async () => {
    if (deps.onClose) {
      await deps.onClose();
    }
  });

  return app;
}
