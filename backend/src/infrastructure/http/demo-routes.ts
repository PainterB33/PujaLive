import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuctionService } from "../../application/auctions.js";
import type { AuthService } from "../../application/auth.js";
import type { DemoBotService } from "../../application/demo-bots.js";
import { UseCaseError } from "../../application/errors.js";
import type { PhotoStorage } from "../../application/ports.js";
import type { EnvConfig } from "../../config/env.js";
import { ERROR_CODES } from "../../domain/errors.js";
import { demoAuctionPhoto } from "../photos/demo-auction-photo.js";
import { SESSION_COOKIE_NAME } from "./cookies.js";

const idParamsSchema = z.object({ id: z.string().uuid() });

export interface DemoRoutesDeps {
  auth: AuthService;
  auctions: AuctionService;
  photoStorage: PhotoStorage;
  env: EnvConfig;
  /** RF-014 demo bidders; the route is only registered when provided. */
  demoBots?: DemoBotService;
}

/**
 * RF-009/RF-014 demo endpoints. Only registered behind a session; the whole
 * surface is gated by DEMO_MODE_ENABLED so production can turn it off with
 * one flag.
 */
export function registerDemoRoutes(app: FastifyInstance, deps: DemoRoutesDeps): void {
  const { auth, auctions, photoStorage, env, demoBots } = deps;

  app.post("/api/demo/auctions", async (request: FastifyRequest, reply) => {
    if (!env.DEMO_MODE_ENABLED) {
      throw new UseCaseError(ERROR_CODES.DEMO_MODE_DISABLED, 403);
    }
    const token = request.cookies[SESSION_COOKIE_NAME];
    const user = token ? await auth.getUserByToken(token) : null;
    if (!user) {
      throw new UseCaseError(ERROR_CODES.UNAUTHORIZED, 401);
    }

    const photoUrl = await photoStorage.store(await demoAuctionPhoto());
    const auction = await auctions.createDemo(user.id, photoUrl);
    return reply.code(201).send(auction);
  });

  if (demoBots) {
    // RF-014: session required, demo auctions only (AUCTION_NOT_DEMO otherwise).
    app.post(
      "/api/demo/auctions/:id/bots",
      { schema: { params: idParamsSchema } },
      async (request: FastifyRequest, reply) => {
        if (!env.DEMO_MODE_ENABLED) {
          throw new UseCaseError(ERROR_CODES.DEMO_MODE_DISABLED, 403);
        }
        const token = request.cookies[SESSION_COOKIE_NAME];
        const user = token ? await auth.getUserByToken(token) : null;
        if (!user) {
          throw new UseCaseError(ERROR_CODES.UNAUTHORIZED, 401);
        }
        const { id } = request.params as z.infer<typeof idParamsSchema>;
        const result = await demoBots.activate(id);
        return reply.code(201).send(result);
      },
    );
  }
}
