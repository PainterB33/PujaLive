import type { CookieSerializeOptions } from "@fastify/cookie";
import type { EnvConfig } from "../../config/env.js";

export const SESSION_COOKIE_NAME = "pujalive_session";

export function buildSessionCookieOptions(env: EnvConfig): CookieSerializeOptions {
  return {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: env.COOKIE_SAMESITE,
    path: "/",
    maxAge: env.SESSION_TTL_HOURS * 60 * 60,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  };
}
