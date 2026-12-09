import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ERROR_CODES } from "../../domain/errors.js";
import { SESSION_COOKIE_NAME } from "./cookies.js";

/**
 * Rate limits (§5.6): a general per-IP limit, a stricter one for the
 * credential endpoints (keyed by IP + email so one abusive account cannot
 * lock out other users on the same IP), and a per-user cap on bids keyed by
 * the session cookie (each login issues a new token ≈ one user).
 */
export const RATE_LIMITS = {
  global: { max: 300, timeWindowMs: 60_000 },
  authCredentials: { max: 10, timeWindowMs: 15 * 60_000 },
  bids: { max: 20, timeWindowMs: 10_000 },
} as const;

const AUTH_CREDENTIAL_PATHS = new Set(["/api/auth/login", "/api/auth/register"]);
const BID_ROUTE_PATH = "/api/auctions/:id/bids";

function requestPath(req: FastifyRequest): string {
  const routeUrl = req.routeOptions?.url;
  if (typeof routeUrl === "string") return routeUrl;
  return (req.raw.url ?? "").split("?")[0] ?? "";
}

function isAuthCredentialsRequest(req: FastifyRequest): boolean {
  return req.method === "POST" && AUTH_CREDENTIAL_PATHS.has(requestPath(req));
}

function isBidRequest(req: FastifyRequest): boolean {
  return req.method === "POST" && requestPath(req) === BID_ROUTE_PATH;
}

function bodyEmail(req: FastifyRequest): string | null {
  const body = req.body as { email?: unknown } | undefined;
  return typeof body?.email === "string" ? body.email.trim().toLowerCase() : null;
}

function limitFor(req: FastifyRequest): { max: number; timeWindowMs: number } {
  if (isBidRequest(req)) return RATE_LIMITS.bids;
  if (isAuthCredentialsRequest(req)) return RATE_LIMITS.authCredentials;
  return RATE_LIMITS.global;
}

export async function registerRateLimit(app: FastifyInstance): Promise<void> {
  await app.register(rateLimit, {
    // preHandler so request.body is parsed and the email key is available.
    hook: "preHandler",
    global: true,
    max: (req) => limitFor(req).max,
    timeWindow: (req) => limitFor(req).timeWindowMs,
    keyGenerator: (req) => {
      if (isBidRequest(req)) {
        // Per-user cap (§5.6): the session token identifies the bidder;
        // anonymous requests fall back to IP and get 401 anyway.
        const token = req.cookies?.[SESSION_COOKIE_NAME];
        return token ? `bid|${token}` : `bid|${req.ip}`;
      }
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
