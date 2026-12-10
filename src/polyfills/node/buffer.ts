/**
 * `node:buffer` (10 §2, S6.1).
 *
 * Backed by the vendored `buffer` v6 (Feross), which is what browser bundlers have shipped as
 * `Buffer` for years and matches Node's `Buffer` API surface for the members packages actually use.
 * Node-only additions on top of it: `Blob`, `File`, `atob`/`btoa`, `transcode`, `constants`,
 * and `isAscii`/`isUtf8` (Node 19+).
 *
 * `Buffer` is a `Uint8Array` subclass, so `instanceof Uint8Array` and typed-array interop hold,
 * which matters because the whole runtime passes `Uint8Array`s around (CLAUDE.md style).
 */
import vendorBuffer from 'buffer';
import { novaError } from '../../shared/errors';

/** The `Buffer` constructor surface (vendored `buffer` v6, which ships its own typings). */
export type BufferCtor = typeof vendorBuffer.Buffer;

/** `node:buffer` module exports. */
export interface BufferHost {
  Buffer: BufferCtor;
  [key: string]: unknown;
}

/**
 * Builds the `node:buffer` namespace.
 *
 * `transcode` is limited to the encodings that can be done correctly with `TextEncoder`/`TextDecoder`
 * (`utf8`, `latin1`/`binary`, `ascii`, `utf16le`/`ucs2`). Anything else — base64, hex, and the ICU
 * encodings Node supports — throws `ERR_NOT_SUPPORTED_IN_BROWSER` rather than producing wrong bytes
 * (golden rule 6: unsupported must be loud).
 */
export function createBufferBuiltin(): BufferHost {
  const Buffer = vendorBuffer.Buffer;

  const isEncoding = (enc: string): boolean =>
    [
      'utf8',
      'utf-8',
      'hex',
      'base64',
      'base64url',
      'ascii',
      'latin1',
      'binary',
      'ucs2',
      'ucs-2',
      'utf16le',
      'utf-16le',
    ].includes(enc.toLowerCase());

  const transcode = (source: Uint8Array, fromEnc: string, toEnc: string): Uint8Array => {
    const from = normalise(fromEnc);
    const to = normalise(toEnc);
    if (from === to) return Buffer.from(source);
    const supported = new Set(['utf8', 'latin1', 'ascii', 'utf16le']);
    if (!supported.has(from) || !supported.has(to)) {
      throw novaError(
        'ERR_NOT_SUPPORTED_IN_BROWSER',
        {
          api: `buffer.transcode(${fromEnc} → ${toEnc})`,
          hint: 'transcode supports utf8, latin1, ascii and utf16le; convert via Buffer.from(str, enc).toString(enc) for base64/hex',
        },
      );
    }
    const text = decode(source, from);
    return Buffer.from(encodeBytes(text, to));
  };

  const out = {
    Buffer,
    SlowBuffer: (size: number) => Buffer.allocUnsafe(size),
    /**
     * `buffer.constants`: Node's limits. `MAX_LENGTH` matches Node 22 on 64-bit
     * (`2 ** 32` on modern V8); we keep Node's value so packages that branch on it behave the same.
     */
    constants: {
      MAX_LENGTH: 4_294_967_296,
      MAX_STRING_LENGTH: 536_870_888,
    },
    kMaxLength: 4_294_967_296,
    kStringMaxLength: 536_870_888,
    atob: (data: string): string => globalThis.atob(data),
    btoa: (data: string): string => globalThis.btoa(data),
    transcode,
    isUtf8: (input: Uint8Array): boolean => {
      // A well-formed UTF-8 check without BOM detection subtleties: decode and re-encode.
      try {
        return equalBytes(Buffer.from(decode(input, 'utf8'), 'utf8'), input);
      } catch {
        return false;
      }
    },
    isAscii: (input: Uint8Array): boolean => input.every((b) => b < 0x80),
    isEncoding,
    Blob: globalThis.Blob,
    File: (globalThis as { File?: unknown }).File,
    resolveObjectURL: (url: string): unknown => (globalThis.URL as unknown as { resolveObjectURL?: (u: string) => unknown }).resolveObjectURL?.(url),
  };
  return out as unknown as BufferHost;
}

function normalise(enc: string): string {
  const e = enc.toLowerCase();
  if (e === 'utf-8') return 'utf8';
  if (e === 'binary') return 'latin1';
  if (e === 'ucs-2' || e === 'utf-16le') return 'utf16le';
  return e;
}

function decode(source: Uint8Array, enc: string): string {
  switch (enc) {
    case 'utf8':
      return new TextDecoder('utf-8').decode(source);
    case 'latin1':
    case 'ascii':
      return new TextDecoder('latin1').decode(source);
    case 'utf16le':
      return new TextDecoder('utf-16le').decode(source);
    default:
      return new TextDecoder('utf-8').decode(source);
  }
}

function encodeBytes(text: string, enc: string): Uint8Array {
  switch (enc) {
    case 'utf16le': {
      const out = new Uint8Array(text.length * 2);
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        out[i * 2] = code & 0xff;
        out[i * 2 + 1] = code >>> 8;
      }
      return out;
    }
    case 'latin1':
    case 'ascii': {
      const out = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
      return out;
    }
    default:
      return new TextEncoder().encode(text);
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}
