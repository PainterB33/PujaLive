import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuthService } from "../../application/auth.js";
import { UseCaseError } from "../../application/errors.js";
import type { RegistrationService } from "../../application/registrations.js";
import { ERROR_CODES } from "../../domain/errors.js";
import { SESSION_COOKIE_NAME } from "./cookies.js";

const idParamsSchema = z.object({ id: z.string().uuid() });

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});

const upcomingQuerySchema = z.object({
  withinMinutes: z.coerce.number().int().min(1).max(120).default(10),
});

export interface RegistrationRoutesDeps {
  registrations: RegistrationService;
  auth: AuthService;
}

/**
 * RF-011..RF-013 routes (§7): subscribe/unsubscribe to scheduled auctions and
 * read "mis subastas". All require a session; responses use the public
 * auction shape (alias, never e-mail — RNF-010).
 */
export function registerRegistrationRoutes(
  app: FastifyInstance,
  deps: RegistrationRoutesDeps,
): void {
  const { registrations, auth } = deps;

  async function requireUserId(request: FastifyRequest): Promise<string> {
    const token = request.cookies[SESSION_COOKIE_NAME];
    const user = token ? await auth.getUserByToken(token) : null;
    if (!user) {
      throw new UseCaseError(ERROR_CODES.UNAUTHORIZED, 401);
    }
    return user.id;
  }

  app.post(
    "/api/auctions/:id/registration",
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const userId = await requireUserId(request);
      const { id } = request.params as z.infer<typeof idParamsSchema>;
      const auction = await registrations.register(userId, id);
      return reply.code(201).send(auction);
    },
  );

  // Read-only and anonymous-safe: without a session there is simply no
  // subscription, so guests get `{ registered: false }` (RNF-010 unaffected —
  // it only reveals the caller's own state).
  app.get(
    "/api/auctions/:id/registration",
    { schema: { params: idParamsSchema } },
    async (request) => {
      const token = request.cookies[SESSION_COOKIE_NAME];
      const user = token ? await auth.getUserByToken(token) : null;
      if (!user) return { registered: false };
      const { id } = request.params as z.infer<typeof idParamsSchema>;
      return { registered: await registrations.isRegistered(user.id, id) };
    },
  );

  app.delete(
    "/api/auctions/:id/registration",
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const userId = await requireUserId(request);
      const { id } = request.params as z.infer<typeof idParamsSchema>;
      await registrations.unregister(userId, id);
      return reply.code(204).send();
    },
  );

  app.get(
    "/api/me/registrations",
    { schema: { querystring: listQuerySchema } },
    async (request) => {
      const userId = await requireUserId(request);
      const query = request.query as z.infer<typeof listQuerySchema>;
      return registrations.listMine(userId, query);
    },
  );

  // RF-012: polled by the front (~every 30 s) while a session is open.
  app.get(
    "/api/me/registrations/upcoming",
    { schema: { querystring: upcomingQuerySchema } },
    async (request) => {
      const userId = await requireUserId(request);
      const query = request.query as z.infer<typeof upcomingQuerySchema>;
      return registrations.listUpcoming(userId, query.withinMinutes);
    },
  );
}
