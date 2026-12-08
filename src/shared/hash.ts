/**
 * Hashes shared by kernel and workers (05 §3, S1.4).
 * - `fnv1a32`: SharedVFS path hash (07 §3, `pathHash`).
 * - `fnv1a64`: TransformCache content hash (09 §4.6).
 * - `sha256Hex`: async WebCrypto digest (wasm cache keys, build hashes).
 */
import { utf8Encode } from './encoding';

const FNV32_OFFSET = 0x811c9dc5;
const FNV32_PRIME = 0x01000193;

/** FNV-1a 32-bit over bytes (strings are hashed as UTF-8). Returns an unsigned 32-bit integer. */
export function fnv1a32(input: string | Uint8Array): number {
  const bytes = typeof input === 'string' ? utf8Encode(input) : input;
  let h = FNV32_OFFSET;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, FNV32_PRIME);
  }
  return h >>> 0;
}

const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const MASK64 = 0xffffffffffffffffn;

/** FNV-1a 64-bit over bytes (strings as UTF-8). Returns 16 lowercase hex characters. */
export function fnv1a64(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? utf8Encode(input) : input;
  // Two 32-bit halves avoid a BigInt multiply per byte on large files.
  let hi = Number(FNV64_OFFSET >> 32n) >>> 0;
  let lo = Number(FNV64_OFFSET & 0xffffffffn) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    lo = (lo ^ bytes[i]!) >>> 0;
    // (hi:lo) * 0x100000001b3 = (hi:lo) * 0x1b3 + (lo << 40)
    const loMul = lo * 0x1b3;
    const newLo = loMul >>> 0;
    const carry = Math.floor(loMul / 0x100000000);
    hi = (Math.imul(hi, 0x1b3) + carry + ((lo << 8) >>> 0)) >>> 0;
    lo = newLo;
  }
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}

/** Reference BigInt FNV-1a 64 (slow; used by tests to check {@link fnv1a64}). */
export function fnv1a64Reference(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? utf8Encode(input) : input;
  let h = FNV64_OFFSET;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i]!);
    h = (h * FNV64_PRIME) & MASK64;
  }
  return h.toString(16).padStart(16, '0');
}

/** SHA-256 via WebCrypto; returns 64 lowercase hex characters. */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? utf8Encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  let out = '';
  for (const b of new Uint8Array(digest)) out += b.toString(16).padStart(2, '0');
  return out;
}
