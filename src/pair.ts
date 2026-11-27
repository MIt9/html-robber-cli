// Service side of pairing + mutual challenge-response. Extension side: extension/protocol.js (same transcript).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const PAIR_TTL_MS = 10 * 60_000;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols: byte & 31 is uniform
export const NONCE_RE = /^[0-9a-f]{32}$/;

// `label|port|extNonce|svcNonce`; the port binds the proof to this socket (no relay through another port).
export const mac = (key: string, label: string, port: number, ne: string, ns: string) =>
  createHmac("sha256", key).update(`${label}|${port}|${ne}|${ns}`).digest();
export const macOk = (got: unknown, want: Buffer) => typeof got === "string" && /^[0-9a-f]{64}$/.test(got) && timingSafeEqual(Buffer.from(got, "hex"), want);

// One live code at a time, in service memory only: single use, TTL. Wrong proofs neither burn nor lock it (a forged peer
// could otherwise burn or lock out the user's code); the service allows one try per socket, and 80 bits in 10 min at
// any local connection rate stays unguessable.
export class PairCode {
  private c: { key: string; exp: number } | null = null;
  constructor(private now = Date.now) {}
  issue() {
    const key = [...randomBytes(16)].map((b) => ALPHABET[b & 31]).join("");
    this.c = { key, exp: this.now() + PAIR_TTL_MS };
    return { code: key.match(/.{4}/g)!.join("-"), expiresAt: this.c.exp };
  }
  clear() { this.c = null; }
  // check(key) verifies the peer's proof keyed by the code; the code itself never leaves this process.
  take(check: (key: string) => boolean): "ok" | "none" | "expired" | "bad" {
    const c = this.c;
    if (!c) return "none";
    if (this.now() > c.exp) { this.c = null; return "expired"; }
    if (check(c.key)) { this.c = null; return "ok"; }
    return "bad";
  }
}
