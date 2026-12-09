import type { PhotoStorage, ProcessedPhoto } from "../../application/ports.js";

export interface CloudinaryConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  /** Optional folder prefix inside the Cloudinary media library. */
  folder?: string;
}

interface CloudinaryUploadResponse {
  secure_url?: string;
}

/**
 * Cloudinary adapter using the Upload API with HTTP Basic auth
 * (api_key:api_secret) — no signature needed for server-side calls.
 * Docs: https://cloudinary.com/documentation/upload_images
 */
export class CloudinaryPhotoStorage implements PhotoStorage {
  private readonly uploadUrl: string;
  private readonly publicBaseUrl: string;
  private readonly authHeader: string;

  constructor(private readonly config: CloudinaryConfig) {
    this.uploadUrl = `https://api.cloudinary.com/v1_1/${config.cloudName}/image/upload`;
    this.publicBaseUrl = `https://res.cloudinary.com/${config.cloudName}/`;
    this.authHeader = `Basic ${Buffer.from(`${config.apiKey}:${config.apiSecret}`).toString("base64")}`;
  }

  ownsUrl(url: string): boolean {
    return url.startsWith(this.publicBaseUrl);
  }

  async store(photo: ProcessedPhoto): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([photo.data], { type: photo.contentType }), "photo.webp");
    if (this.config.folder) {
      form.append("folder", this.config.folder);
    }

    const response = await fetch(this.uploadUrl, {
      method: "POST",
      headers: { Authorization: this.authHeader },
      body: form,
    });

    if (!response.ok) {
      throw new Error(`Cloudinary upload failed with status ${response.status}`);
    }

    const json = (await response.json()) as CloudinaryUploadResponse;
    if (!json.secure_url) {
      throw new Error("Cloudinary upload response missing secure_url");
    }
    return json.secure_url;
  }
}
