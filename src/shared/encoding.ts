/**
 * UTF-8 and base64 helpers usable on the main thread, in workers and in the SW (05 §3, S1.4).
 * No `Buffer`: these run where Node globals do not exist.
 */

const encoder = new TextEncoder();
// `ignoreBOM: true` means "do not treat the BOM specially", i.e. keep it in the output.
const decoderKeepBom = new TextDecoder('utf-8', { ignoreBOM: true });
const decoderStripBom = new TextDecoder('utf-8');

/** Encodes a string as UTF-8. Lone surrogates become U+FFFD, like Node's `Buffer.from(s)`. */
export function utf8Encode(text: string): Uint8Array {
  return encoder.encode(text);
}

/**
 * Decodes UTF-8 bytes. Invalid sequences become U+FFFD (like Node's `buf.toString()`).
 * A leading BOM is kept unless `stripBom` is true (the module loader strips it, 09 §4).
 */
export function utf8Decode(bytes: Uint8Array, stripBom = false): string {
  return (stripBom ? decoderStripBom : decoderKeepBom).decode(bytes);
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = (() => {
  const t = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i;
  t['-'.charCodeAt(0)] = 62; // base64url
  t['_'.charCodeAt(0)] = 63;
  return t;
})();

/** Encodes bytes as standard base64 with padding. */
export function base64Encode(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + B64[n & 63]!;
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    out += `${B64[(n >> 18) & 63]!}${B64[(n >> 12) & 63]!}==`;
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += `${B64[(n >> 18) & 63]!}${B64[(n >> 12) & 63]!}${B64[(n >> 6) & 63]!}=`;
  }
  return out;
}

/**
 * Decodes base64 or base64url. Like Node's `Buffer.from(s, 'base64')`, it is lenient: whitespace and
 * other invalid characters are skipped and decoding stops at the first `=`.
 */
export function base64Decode(text: string): Uint8Array {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4) + 3);
  let len = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 61 /* = */) break;
    const v = c < 256 ? B64_LOOKUP[c]! : -1;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[len++] = (acc >> bits) & 0xff;
    }
  }
  return out.slice(0, len);
}
