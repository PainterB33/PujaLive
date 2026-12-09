import { fileTypeFromBuffer } from "file-type";
import sharp from "sharp";
import type { ProcessedPhoto } from "../../application/ports.js";
import { UseCaseError } from "../../application/errors.js";
import { ERROR_CODES } from "../../domain/errors.js";

/**
 * Photo ingestion pipeline (§5.5, RNF-009):
 * 1. Reject empty or > 2 MB payloads.
 * 2. Detect the real type by content (never trust the client MIME type);
 *    only jpeg/png/webp are accepted.
 * 3. Re-encode with sharp: auto-orient from EXIF, fit inside 1280 px,
 *    output WebP with no metadata (EXIF stripped).
 */
export const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
export const MAX_PHOTO_DIMENSION = 1280;

const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function photoError(params?: Record<string, string | number | boolean>): UseCaseError {
  return new UseCaseError(ERROR_CODES.VALIDATION_ERROR, 400, "photo", params);
}

export async function processAuctionPhoto(input: Uint8Array): Promise<ProcessedPhoto> {
  if (input.byteLength === 0 || input.byteLength > MAX_PHOTO_BYTES) {
    throw photoError({ maxBytes: MAX_PHOTO_BYTES });
  }

  const detected = await fileTypeFromBuffer(input);
  if (!detected || !ALLOWED_MIME_TYPES.has(detected.mime)) {
    throw photoError({ reason: "unsupported_type" });
  }

  const data = await sharp(Buffer.from(input))
    .rotate()
    .resize({
      width: MAX_PHOTO_DIMENSION,
      height: MAX_PHOTO_DIMENSION,
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp({ quality: 82 })
    .toBuffer();

  return { data: new Uint8Array(data), contentType: "image/webp" };
}
