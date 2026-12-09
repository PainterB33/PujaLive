import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ERROR_CODES } from "../../domain/errors.js";

/**
 * Rate limits (§5.6): a general per-IP limit plus a stricter one for the
 * credential endpoints, keyed by IP + email so one abusive account cannot
 * lock out other users on the same IP (and vice versa).
 */
export const RATE_LIMITS = {
  global: { max: 300, timeWindowMs: 60_000 },
  authCredentials: { max: 10, timeWindowMs: 15 * 60_000 },
} as const;

const AUTH_CREDENTIAL_PATHS = new Set(["/api/auth/login", "/api/auth/register"]);

function requestPath(req: FastifyRequest): string {
  const routeUrl = req.routeOptions?.url;
  if (typeof routeUrl === "string") return routeUrl;
  return (req.raw.url ?? "").split("?")[0] ?? "";
}

function isAuthCredentialsRequest(req: FastifyRequest): boolean {
  return req.method === "POST" && AUTH_CREDENTIAL_PATHS.has(requestPath(req));
}

function bodyEmail(req: FastifyRequest): string | null {
  const body = req.body as { email?: unknown } | undefined;
  return typeof body?.email === "string" ? body.email.trim().toLowerCase() : null;
}

export async function registerRateLimit(app: FastifyInstance): Promise<void> {
  await app.register(rateLimit, {
    // preHandler so request.body is parsed and the email key is available.
    hook: "preHandler",
    global: true,
    max: (req) =>
      isAuthCredentialsRequest(req) ? RATE_LIMITS.authCredentials.max : RATE_LIMITS.global.max,
    timeWindow: (req) =>
      isAuthCredentialsRequest(req)
        ? RATE_LIMITS.authCredentials.timeWindowMs
        : RATE_LIMITS.global.timeWindowMs,
    keyGenerator: (req) => {
      if (isAuthCredentialsRequest(req)) {
        const email = bodyEmail(req);
        return email ? `${req.ip}|${email}` : req.ip;
      }
      return req.ip;
    },
    // The plugin throws the returned value, so it must be an Error carrying
    // statusCode + our domain code for the uniform error handler (§5.6).
    errorResponseBuilder: (_req, context) => {
      const error = new Error("Rate limit exceeded") as Error & {
        statusCode: number;
        code: string;
      };
      error.statusCode = context.statusCode;
      error.code = ERROR_CODES.RATE_LIMIT_EXCEEDED;
      return error;
    },
  });
}
