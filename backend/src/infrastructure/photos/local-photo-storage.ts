import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PhotoStorage, ProcessedPhoto } from "../../application/ports.js";

/** Public URL prefix under which the app serves `LOCAL_UPLOAD_DIR` (§5.5). */
export const LOCAL_PHOTO_URL_PREFIX = "/uploads/";

const STORED_FILE_PATTERN = /^[\w-]+\.webp$/;

/**
 * Local disk storage for development and tests. NOTE: on Render the disk is
 * ephemeral — production uses Cloudinary (RNF-005).
 */
export class LocalPhotoStorage implements PhotoStorage {
  constructor(private readonly dir: string) {}

  async store(photo: ProcessedPhoto): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const fileName = `${randomUUID()}.webp`;
    await writeFile(path.join(this.dir, fileName), photo.data);
    return `${LOCAL_PHOTO_URL_PREFIX}${fileName}`;
  }

  ownsUrl(url: string): boolean {
    if (!url.startsWith(LOCAL_PHOTO_URL_PREFIX)) return false;
    const fileName = url.slice(LOCAL_PHOTO_URL_PREFIX.length);
    return STORED_FILE_PATTERN.test(fileName) && !fileName.includes("..");
  }
}
