import type { FastifyReply, FastifyRequest } from "fastify";
import type { EnvConfig } from "../../config/env.js";
import { ERROR_CODES } from "../../domain/errors.js";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function extractHeaderOrigin(value: string | undefined): string | null {
  if (!value) return null;
  if (value === "null") return "null";
  try {
    return new URL(value).origin;
  } catch {
    return "__invalid__";
  }
}

export function createOriginCheckHook(env: EnvConfig) {
  const allowedOrigins = new Set<string>([env.APP_ORIGIN, ...env.CORS_ALLOWED_ORIGINS]);

  return async function originCheck(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!MUTATING_METHODS.has(request.method)) {
      return;
    }

    // Payment webhooks authenticate via cryptographic signature, not browser Origin
    const path = request.url.split("?")[0] ?? request.url;
    if (path.startsWith("/api/webhooks/")) {
      return;
    }

    const originHeader = request.headers.origin;
    if (originHeader !== undefined) {
      if (!allowedOrigins.has(originHeader)) {
        await reply.code(403).send({ error: { code: ERROR_CODES.FORBIDDEN_ORIGIN } });
      }
      return;
    }

    // Fallback to Referer when Origin is absent; non-browser clients (e.g. curl) omit both
    const refererOrigin = extractHeaderOrigin(request.headers.referer);
    if (refererOrigin !== null && !allowedOrigins.has(refererOrigin)) {
      await reply.code(403).send({ error: { code: ERROR_CODES.FORBIDDEN_ORIGIN } });
    }
  };
}
