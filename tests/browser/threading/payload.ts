/** Self-checking file contents for torture tests: [version u32][length u32][pattern…]. */
export function makePayload(version: number): Uint8Array {
  const len = 16 + ((version * 7) % 2000);
  const out = new Uint8Array(len);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, version, true);
  dv.setUint32(4, len, true);
  for (let k = 8; k < len; k++) out[k] = (version + k * 31) & 255;
  return out;
}

/** True if bytes are one whole, untorn payload. */
export function checkPayload(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(0, true);
  if (dv.getUint32(4, true) !== bytes.byteLength || bytes.byteLength !== 16 + ((version * 7) % 2000)) return false;
  for (let k = 8; k < bytes.byteLength; k++) if (bytes[k] !== ((version + k * 31) & 255)) return false;
  return true;
}
