import fastifyMultipart from "@fastify/multipart";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuctionService } from "../../application/auctions.js";
import type { AuthService } from "../../application/auth.js";
import type { BidService } from "../../application/bids.js";
import { UseCaseError } from "../../application/errors.js";
import type { PhotoStorage } from "../../application/ports.js";
import { AUCTION_CATEGORIES, AUCTION_STATUSES } from "../../domain/auction.js";
import type { CreateAuctionInput } from "../../domain/auction.js";
import { ERROR_CODES } from "../../domain/errors.js";
import { SESSION_COOKIE_NAME } from "./cookies.js";
import { MAX_PHOTO_BYTES, processAuctionPhoto } from "../photos/pipeline.js";

const listQuerySchema = z.object({
  q: z.string().max(100).optional(),
  category: z.enum(AUCTION_CATEGORIES).optional(),
  status: z.enum(AUCTION_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});

const idParamsSchema = z.object({ id: z.string().uuid() });

const bidBodySchema = z.object({
  amount: z.number().int(),
});

export interface AuctionRoutesDeps {
  auctions: AuctionService;
  bids: BidService;
  auth: AuthService;
  photoStorage: PhotoStorage;
}

interface ParsedAuctionForm {
  fields: Record<string, string>;
  photo?: Uint8Array;
}

/** Reads a multipart body: text fields plus at most one `photo` file. */
async function parseAuctionForm(request: FastifyRequest): Promise<ParsedAuctionForm> {
  const fields: Record<string, string> = {};
  let photo: Uint8Array | undefined;

  for await (const part of request.parts()) {
    if (part.type === "file") {
      let buffer: Uint8Array;
      try {
        buffer = new Uint8Array(await part.toBuffer());
      } catch {
        // multipart fileSize limit → same contract as the pipeline check
        throw new UseCaseError(ERROR_CODES.VALIDATION_ERROR, 400, "photo", {
          maxBytes: MAX_PHOTO_BYTES,
        });
      }
      if (part.fieldname === "photo" && photo === undefined) {
        photo = buffer;
      }
      // Extra files are drained and ignored.
    } else {
      fields[part.fieldname] = String(part.value);
    }
  }
  return { fields, photo };
}

function toInt(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return Number.NaN;
  return Number(value);
}

function toInput(fields: Record<string, string>): CreateAuctionInput {
  const startsAtRaw = fields.starts_at;
  return {
    title: fields.title ?? "",
    description: fields.description ?? "",
    category: fields.category ?? "",
    startingPrice: toInt(fields.starting_price),
    minIncrement: toInt(fields.min_increment),
    startsAt: startsAtRaw ? Date.parse(startsAtRaw) : Number.NaN,
    durationSeconds: toInt(fields.duration_seconds),
  };
}

async function resolvePhotoUrl(
  photo: Uint8Array | undefined,
  photoStorage: PhotoStorage,
): Promise<string | undefined> {
  if (!photo) return undefined;
  const processed = await processAuctionPhoto(photo);
  return photoStorage.store(processed);
}

export async function registerAuctionRoutes(
  app: FastifyInstance,
  deps: AuctionRoutesDeps,
): Promise<void> {
  const { auctions, bids, auth, photoStorage } = deps;

  await app.register(fastifyMultipart, {
    limits: { fileSize: MAX_PHOTO_BYTES },
  });

  async function requireUserId(request: FastifyRequest): Promise<string> {
    const token = request.cookies[SESSION_COOKIE_NAME];
    const user = token ? await auth.getUserByToken(token) : null;
    if (!user) {
      throw new UseCaseError(ERROR_CODES.UNAUTHORIZED, 401);
    }
    return user.id;
  }

  app.get("/api/auctions", { schema: { querystring: listQuerySchema } }, async (request) => {
    const query = request.query as z.infer<typeof listQuerySchema>;
    return auctions.list(query);
  });

  app.get("/api/auctions/:id", { schema: { params: idParamsSchema } }, async (request) => {
    const { id } = request.params as z.infer<typeof idParamsSchema>;
    return auctions.getById(id);
  });

  app.post("/api/auctions", async (request, reply) => {
    const sellerId = await requireUserId(request);
    const { fields, photo } = await parseAuctionForm(request);
    const photoUrl = await resolvePhotoUrl(photo, photoStorage);
    const auction = await auctions.create(sellerId, toInput(fields), photoUrl);
    return reply.code(201).send(auction);
  });

  app.put("/api/auctions/:id", { schema: { params: idParamsSchema } }, async (request) => {
    const sellerId = await requireUserId(request);
    const { id } = request.params as z.infer<typeof idParamsSchema>;
    const { fields, photo } = await parseAuctionForm(request);

    let photoUrl: string | undefined;
    if (photo) {
      photoUrl = await resolvePhotoUrl(photo, photoStorage);
    } else if (fields.photo_url !== undefined) {
      // Clients may echo the current URL to keep it; foreign URLs are rejected.
      if (!photoStorage.ownsUrl(fields.photo_url)) {
        throw new UseCaseError(ERROR_CODES.VALIDATION_ERROR, 400, "photo_url");
      }
      photoUrl = fields.photo_url;
    }

    const auction = await auctions.update(sellerId, id, toInput(fields), photoUrl);
    return auction;
  });

  app.post("/api/auctions/:id/cancel", { schema: { params: idParamsSchema } }, async (request) => {
    const sellerId = await requireUserId(request);
    const { id } = request.params as z.infer<typeof idParamsSchema>;
    return auctions.cancel(sellerId, id);
  });

  // §5.1/§7: authenticated bid placement. Rejections carry a domain `code`
  // (BID_SELF, BID_TOO_LOW, BID_TOO_LATE, AUCTION_NOT_LIVE, …) via UseCaseError.
  app.post(
    "/api/auctions/:id/bids",
    { schema: { params: idParamsSchema, body: bidBodySchema } },
    async (request, reply) => {
      const bidderId = await requireUserId(request);
      const { id } = request.params as z.infer<typeof idParamsSchema>;
      const { amount } = request.body as z.infer<typeof bidBodySchema>;
      const accepted = await bids.placeBid(bidderId, id, amount);
      return reply.code(201).send(accepted);
    },
  );
}
