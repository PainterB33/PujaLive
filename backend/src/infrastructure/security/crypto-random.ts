import { randomInt } from "node:crypto";
import type { RandomSource } from "../../application/ports.js";

export class CryptoRandomSource implements RandomSource {
  int(maxExclusive: number): number {
    return randomInt(maxExclusive);
  }
}
