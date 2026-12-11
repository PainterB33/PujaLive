import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { AuthService } from "../../application/auth.js";
import type { EnvConfig } from "../../config/env.js";
import type { EmailVerificationService } from "../../application/verification.js";
import { ERROR_CODES } from "../../domain/errors.js";
import { SESSION_COOKIE_NAME, buildSessionCookieOptions } from "./cookies.js";

const registerBodySchema = z.object({
  name: z.string(),
  email: z.string(),
  password: z.string(),
});

const loginBodySchema = z.object({
  email: z.string(),
  password: z.string(),
});

const verifyEmailBodySchema = z.object({
  token: z.string().min(1).max(200),
});

type RegisterBody = z.infer<typeof registerBodySchema>;
type LoginBody = z.infer<typeof loginBodySchema>;

export interface AuthRoutesDeps {
  auth: AuthService;
  env: EnvConfig;
  /** RF-013: sends the verification email on register and verifies tokens. */
  verification?: EmailVerificationService;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): void {
  const { auth, env, verification } = deps;
  const cookieOptions = buildSessionCookieOptions(env);

  const setSessionCookie = (reply: FastifyReply, token: string): void => {
    void reply.setCookie(SESSION_COOKIE_NAME, token, cookieOptions);
  };
  const clearSessionCookie = (reply: FastifyReply): void => {
    void reply.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
  };

  app.post(
    "/api/auth/register",
    { schema: { body: registerBodySchema } },
    async (request, reply) => {
      const result = await auth.register(request.body as RegisterBody);
      setSessionCookie(reply, result.sessionToken);
      // RF-013: verification email is best effort — never fail the signup.
      if (verification) {
        try {
          await verification.sendForUser(result.user.id);
        } catch (err) {
          request.log.warn(
            {
              event: "email.verification_enqueue_failed",
              error: err instanceof Error ? err.name : "unknown",
            },
            "verification email could not be queued",
          );
        }
      }
      return reply.code(201).send({ user: result.user });
    },
  );

  app.post("/api/auth/login", { schema: { body: loginBodySchema } }, async (request, reply) => {
    const result = await auth.login(request.body as LoginBody);
    setSessionCookie(reply, result.sessionToken);
    return { user: result.user };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    await auth.logout(request.cookies[SESSION_COOKIE_NAME]);
    clearSessionCookie(reply);
    return reply.code(204).send();
  });

  app.get("/api/auth/me", async (request, reply) => {
    const user = await auth.getUserByToken(request.cookies[SESSION_COOKIE_NAME]);
    if (!user) {
      return reply.code(401).send({ error: { code: ERROR_CODES.UNAUTHORIZED } });
    }
    return { user };
  });

  if (verification) {
    app.post(
      "/api/auth/verify-email",
      { schema: { body: verifyEmailBodySchema } },
      async (request) => {
        const { token } = request.body as z.infer<typeof verifyEmailBodySchema>;
        await verification.verify(token);
        return { verified: true };
      },
    );
  }

  app.post("/api/auth/demo", async (request, reply) => {
    const result = await auth.enterDemo();
    setSessionCookie(reply, result.sessionToken);
    return { user: result.user };
  });
}
