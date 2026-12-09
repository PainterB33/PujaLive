import { createHash, randomBytes } from "node:crypto";
import type { SessionTokens } from "../../application/ports.js";

/**
 * Opaque session tokens: 32 random bytes, base64url on the wire.
 * Only the SHA-256 hex digest is stored (§5.6).
 */
export class CryptoSessionTokens implements SessionTokens {
  issue(): { token: string; tokenHash: string } {
    const token = randomBytes(32).toString("base64url");
    return { token, tokenHash: this.hash(token) };
  }

  hash(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }
}
