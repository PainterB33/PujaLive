import type { EnvConfig } from "../../config/env.js";
import type { PhotoStorage } from "../../application/ports.js";
import { CloudinaryPhotoStorage } from "./cloudinary-photo-storage.js";
import { LocalPhotoStorage } from "./local-photo-storage.js";

/** Selects the PhotoStorage adapter from configuration (§4, RNF-001). */
export function createPhotoStorage(env: EnvConfig): PhotoStorage {
  if (env.PHOTO_STORAGE === "cloudinary") {
    // env validation guarantees CLOUDINARY_URL is set and well-formed.
    const url = new URL(env.CLOUDINARY_URL as string);
    return new CloudinaryPhotoStorage({
      cloudName: url.hostname,
      apiKey: decodeURIComponent(url.username),
      apiSecret: decodeURIComponent(url.password),
      folder: "pujalive/auctions",
    });
  }
  return new LocalPhotoStorage(env.LOCAL_UPLOAD_DIR as string);
}
