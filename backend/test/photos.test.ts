import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { UseCaseError } from "../src/application/errors.js";
import { CloudinaryPhotoStorage } from "../src/infrastructure/photos/cloudinary-photo-storage.js";
import { LocalPhotoStorage } from "../src/infrastructure/photos/local-photo-storage.js";
import {
  MAX_PHOTO_BYTES,
  MAX_PHOTO_DIMENSION,
  processAuctionPhoto,
} from "../src/infrastructure/photos/pipeline.js";

async function solidImage(
  format: "png" | "jpeg" | "webp",
  width = 200,
  height = 150,
): Promise<Uint8Array> {
  const buffer = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 200, g: 60, b: 60 },
    },
  })
    [format]()
    .toBuffer();
  return new Uint8Array(buffer);
}

describe("processAuctionPhoto (§5.5)", () => {
  it.each(["png", "jpeg", "webp"] as const)(
    "accepts a real %s and re-encodes to WebP",
    async (format) => {
      const out = await processAuctionPhoto(await solidImage(format));
      expect(out.contentType).toBe("image/webp");

      const meta = await sharp(Buffer.from(out.data)).metadata();
      expect(meta.format).toBe("webp");
      expect(meta.exif).toBeUndefined();
      expect(meta.width).toBeLessThanOrEqual(MAX_PHOTO_DIMENSION);
      expect(meta.height).toBeLessThanOrEqual(MAX_PHOTO_DIMENSION);
    },
  );

  it("downscales images larger than 1280px", async () => {
    const out = await processAuctionPhoto(await solidImage("png", 2000, 1600));
    const meta = await sharp(Buffer.from(out.data)).metadata();
    expect(meta.width).toBeLessThanOrEqual(MAX_PHOTO_DIMENSION);
    expect(meta.height).toBeLessThanOrEqual(MAX_PHOTO_DIMENSION);
    // aspect ratio preserved (2000x1600 → 1280x1024)
    expect(meta.width).toBe(MAX_PHOTO_DIMENSION);
    expect(meta.height).toBe(1024);
  });

  it("rejects payloads over 2 MB", async () => {
    const big = new Uint8Array(MAX_PHOTO_BYTES + 1);
    await expect(processAuctionPhoto(big)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      field: "photo",
    });
  });

  it("rejects empty payloads", async () => {
    await expect(processAuctionPhoto(new Uint8Array(0))).rejects.toBeInstanceOf(UseCaseError);
  });

  it("rejects files whose real type is not an allowed image", async () => {
    await expect(
      processAuctionPhoto(new TextEncoder().encode("plain text, not an image")),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", field: "photo" });

    const svg = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    await expect(processAuctionPhoto(svg)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      field: "photo",
    });
  });
});

describe("LocalPhotoStorage", () => {
  let dir: string | undefined;

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("stores a webp file and returns a /uploads/ URL it owns", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "pujalive-photos-"));
    const storage = new LocalPhotoStorage(dir);
    const photo = await processAuctionPhoto(await solidImage("jpeg"));

    const url = await storage.store(photo);
    expect(url).toMatch(/^\/uploads\/[\w-]+\.webp$/);
    expect(storage.ownsUrl(url)).toBe(true);

    const saved = await readFile(path.join(dir, url.split("/").pop() as string));
    const meta = await sharp(saved).metadata();
    expect(meta.format).toBe("webp");
  });

  it("does not own foreign or traversal URLs", () => {
    const storage = new LocalPhotoStorage("/tmp/whatever");
    expect(storage.ownsUrl("https://res.cloudinary.com/x/y.webp")).toBe(false);
    expect(storage.ownsUrl("/uploads/../secret.webp")).toBe(false);
    expect(storage.ownsUrl("/uploads/notanimage.png")).toBe(false);
  });
});

describe("CloudinaryPhotoStorage", () => {
  const storage = new CloudinaryPhotoStorage({
    cloudName: "demo-cloud",
    apiKey: "1234567890",
    apiSecret: "secret",
    folder: "pujalive/auctions",
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("owns only URLs from its own cloud", () => {
    expect(storage.ownsUrl("https://res.cloudinary.com/demo-cloud/image/upload/v1/x.webp")).toBe(
      true,
    );
    expect(storage.ownsUrl("https://res.cloudinary.com/other-cloud/x.webp")).toBe(false);
    expect(storage.ownsUrl("/uploads/x.webp")).toBe(false);
  });

  it("uploads with Basic auth to the configured cloud", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ secure_url: "https://res.cloudinary.com/demo-cloud/x.webp" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const photo = await processAuctionPhoto(await solidImage("png"));
    const url = await storage.store(photo);

    expect(url).toBe("https://res.cloudinary.com/demo-cloud/x.webp");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe("https://api.cloudinary.com/v1_1/demo-cloud/image/upload");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from("1234567890:secret").toString("base64")}`,
    );
    expect(init.body).toBeInstanceOf(FormData);
  });

  it("throws when Cloudinary returns an error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("nope", { status: 500 })));
    const photo = await processAuctionPhoto(await solidImage("png"));
    await expect(storage.store(photo)).rejects.toThrow(/500/);
  });
});
