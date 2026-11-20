import { createHash, randomInt } from "node:crypto";
import { isPairCode, PAIR_CODE_ALPHABET } from "../core/index.ts";

export function generatePairCode(): string {
  for (;;) {
    const raw = Array.from({ length: 8 }, () => PAIR_CODE_ALPHABET[randomInt(32)]).join("");
    if (isPairCode(raw)) return raw;
  }
}

export function hashPairCode(raw8: string): string {
  return createHash("sha256").update(raw8).digest("hex");
}
