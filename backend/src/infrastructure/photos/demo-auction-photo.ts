import sharp from "sharp";
import type { ProcessedPhoto } from "../../application/ports.js";

/**
 * RF-009: generated "SUBASTA DEMO" card used by POST /api/demo/auctions.
 * Same treatment as the seed photos (SVG → WebP, no EXIF) so demo lots look
 * intentional in every storage backend.
 */
function demoAuctionSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800">
  <rect width="1200" height="800" fill="#0A1633"/>
  <rect x="48" y="48" width="1104" height="704" fill="none" stroke="#FFD400" stroke-width="10"/>
  <text x="600" y="370" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="110" font-weight="700" fill="#FFD400">SUBASTA DEMO</text>
  <text x="600" y="500" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="48" font-weight="600" fill="#FFFFFF" opacity="0.9">DURA 2 MINUTOS · EMPIEZA YA</text>
</svg>`;
}

export async function demoAuctionPhoto(): Promise<ProcessedPhoto> {
  const data = await sharp(Buffer.from(demoAuctionSvg()))
    .resize({ width: 1200, height: 800, fit: "fill" })
    .webp({ quality: 82 })
    .toBuffer();
  return { data: new Uint8Array(data), contentType: "image/webp" };
}
