/**
 * MD5 (RFC 1321) — `src/polyfills/node/md5.ts`.
 *
 * `@noble/hashes` deliberately omits MD5, but packages still ask for it for non-security uses
 * (content hashes, ETags, `hasha`/`md5-file`), and refusing would break them for no gain: MD5 in a
 * browser tab protects nothing that the same code could not protect elsewhere. It is implemented
 * here so `crypto.createHash('md5')` works, and it is **not** used for anything the runtime itself
 * relies on for integrity.
 *
 * Straightforward little-endian MD5 over the padding-and-blocks definition; verified against Node's
 * `crypto` in `tests/unit/polyfills/crypto.test.ts`.
 */

/** The four shift amounts per round, from RFC 1321. */
const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
] as const;

/** `K[i] = floor(2^32 × abs(sin(i + 1)))`, as the RFC specifies. */
const K = Array.from({ length: 64 }, (_unused, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x1_0000_0000) >>> 0);

/** Computes the MD5 digest of `input`. */
export function md5(input: Uint8Array): Uint8Array {
  const originalLengthBits = BigInt(input.byteLength) * 8n;
  // Pad to 56 mod 64, then append the 64-bit little-endian bit length.
  const paddedLength = (((input.byteLength + 8) >> 6) + 1) << 6;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(input);
  buffer[input.byteLength] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setBigUint64(paddedLength - 8, originalLengthBits, true);

  let a0 = 0x6745_2301;
  let b0 = 0xefcd_ab89;
  let c0 = 0x98ba_dcfe;
  let d0 = 0x1032_5476;

  const m = new Uint32Array(16);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) m[i] = view.getUint32(offset + i * 4, true);

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      f = (f + a + K[i]! + m[g]!) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl(f, S[i]!)) >>> 0;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return out;
}

function rotl(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}
