/**
 * `node:zlib` (10 §7, S6.5).
 *
 * Sync functions use `pako` (pure JS, exact deflate/inflate) and the vendored `brotli` decoder, so
 * `zlib.gzipSync` and friends work inside a `require()` chain where no `await` is possible. They are
 * exported from this module (not only from the builtin object) so `stream.ts` can reuse the same
 * codecs for `zlib.createGzip()` without a module cycle.
 *
 * Stream factories are wired by {@link attachZlibTransforms} once both modules exist.
 *
 * `brotliCompress` is P1 in 10 §7 and throws loudly; decompression works.
 */
import { decompress as brotliDecodeJs } from 'brotli';
import { deflate, deflateRaw, gzip, inflate, inflateRaw, ungzip } from 'pako';
import { novaError } from '../../shared/errors';
import { later } from './schedule';

/** zlib's `constants` (10 §7). */
export const zlibConstants = {
  Z_NO_FLUSH: 0,
  Z_PARTIAL_FLUSH: 1,
  Z_SYNC_FLUSH: 2,
  Z_FULL_FLUSH: 3,
  Z_FINISH: 4,
  Z_BLOCK: 5,
  Z_TREES: 6,
  Z_OK: 0,
  Z_STREAM_END: 1,
  Z_NEED_DICT: 2,
  Z_ERRNO: -1,
  Z_STREAM_ERROR: -2,
  Z_DATA_ERROR: -3,
  Z_MEM_ERROR: -4,
  Z_BUF_ERROR: -5,
  Z_VERSION_ERROR: -6,
  Z_NO_COMPRESSION: 0,
  Z_BEST_SPEED: 1,
  Z_BEST_COMPRESSION: 9,
  Z_DEFAULT_COMPRESSION: -1,
  Z_FILTERED: 1,
  Z_HUFFMAN_ONLY: 2,
  Z_RLE: 3,
  Z_FIXED: 4,
  Z_DEFAULT_STRATEGY: 0,
  ZLIB_VERNUM: 0x12b0,
  DEFLATE: 1,
  INFLATE: 2,
  GZIP: 3,
  GUNZIP: 4,
  DEFLATERAW: 5,
  INFLATERAW: 6,
  UNZIP: 7,
  BROTLI_DECODE: 8,
  BROTLI_ENCODE: 9,
  Z_MIN_WINDOWBITS: 8,
  Z_MAX_WINDOWBITS: 15,
  Z_DEFAULT_WINDOWBITS: 15,
  Z_MIN_CHUNK: 64,
  Z_MAX_CHUNK: Infinity,
  Z_DEFAULT_CHUNK: 16_384,
  Z_MIN_MEMLEVEL: 1,
  Z_MAX_MEMLEVEL: 9,
  Z_DEFAULT_MEMLEVEL: 8,
  Z_MIN_LEVEL: -1,
  Z_MAX_LEVEL: 9,
  Z_DEFAULT_LEVEL: -1,
  BROTLI_OPERATION_PROCESS: 0,
  BROTLI_OPERATION_FLUSH: 1,
  BROTLI_OPERATION_FINISH: 2,
  BROTLI_OPERATION_EMIT_METADATA: 3,
  BROTLI_PARAM_MODE: 0,
  BROTLI_PARAM_QUALITY: 1,
  BROTLI_PARAM_SIZE_HINT: 2,
  BROTLI_PARAM_LGWIN: 3,
  BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING: 4,
  BROTLI_PARAM_LARGE_WINDOW: 5,
  BROTLI_PARAM_NPOSTFIX: 6,
  BROTLI_PARAM_NDIRECT: 7,
} as const;

/** The `Zlib` option bag the sync entry points accept. */
export interface ZlibOptions {
  level?: number;
  windowBits?: number;
  memLevel?: number;
  strategy?: number;
  dictionary?: Uint8Array;
  chunkSize?: number;
  encoding?: string;
}

function toBytes(data: Uint8Array | string): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data;
}

function levelOf(opts?: ZlibOptions): number {
  // pako accepts -1 (default) through 9.
  const level = opts?.level;
  return typeof level === 'number' && level >= -1 && level <= 9 ? level : -1;
}

/** Wraps a codec so corrupt input becomes Node's `Z_DATA_ERROR` rather than a raw pako throw. */
function wrapCodec(fn: () => Uint8Array): Uint8Array {
  try {
    return fn();
  } catch (err) {
    const e = err as Error & { code?: string };
    if (e.code) throw e;
    const coded = new Error(e.message || 'invalid data') as Error & { code: string; errno: number };
    coded.code = 'Z_DATA_ERROR';
    coded.errno = zlibConstants.Z_DATA_ERROR;
    throw coded;
  }
}

/** `zlib.gzipSync`. */
export function gzipSync(data: Uint8Array | string, opts?: ZlibOptions): Uint8Array {
  return wrapCodec(() => gzip(toBytes(data), { level: levelOf(opts) }));
}

/** `zlib.gunzipSync`. */
export function gunzipSync(data: Uint8Array | string): Uint8Array {
  return wrapCodec(() => ungzip(toBytes(data)));
}

/** `zlib.deflateSync`. */
export function deflateSync(data: Uint8Array | string, opts?: ZlibOptions): Uint8Array {
  return wrapCodec(() => deflate(toBytes(data), { level: levelOf(opts) }));
}

/** `zlib.inflateSync`. */
export function inflateSync(data: Uint8Array | string): Uint8Array {
  return wrapCodec(() => inflate(toBytes(data)));
}

/** `zlib.deflateRawSync`. */
export function deflateRawSync(data: Uint8Array | string, opts?: ZlibOptions): Uint8Array {
  return wrapCodec(() => deflateRaw(toBytes(data), { level: levelOf(opts) }));
}

/** `zlib.inflateRawSync`. */
export function inflateRawSync(data: Uint8Array | string): Uint8Array {
  return wrapCodec(() => inflateRaw(toBytes(data)));
}

/** `zlib.unzipSync`: gzip magic `1f 8b`, otherwise zlib-framed deflate (as Node sniffs). */
export function unzipSync(data: Uint8Array | string): Uint8Array {
  const bytes = toBytes(data);
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return wrapCodec(() => ungzip(bytes));
  return wrapCodec(() => inflate(bytes));
}

/** `zlib.brotliDecompressSync`. */
export function brotliDecompressSync(data: Uint8Array | string): Uint8Array {
  return wrapCodec(() => new Uint8Array(brotliDecodeJs(toBytes(data)) as Uint8Array));
}

/** The error for the brotli encoder, which needs a WASM build (P1, 10 §7). */
function brotliUnsupported(api: string): never {
  throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', {
    api: `zlib.${api}`,
    hint: 'brotli compression needs a WASM encoder (P1 in 10 §7); decompression works',
  });
}

/**
 * Builds `node:zlib`.
 *
 * The stream factories are attached later by {@link attachZlibTransforms}, because they need the
 * `Transform` class that lives in `stream.ts`.
 */
export function createZlibBuiltin(): Record<string, unknown> {
  return {
    constants: zlibConstants,
    codes: {
      Z_OK: zlibConstants.Z_OK,
      Z_STREAM_END: zlibConstants.Z_STREAM_END,
      Z_NEED_DICT: zlibConstants.Z_NEED_DICT,
      Z_ERRNO: zlibConstants.Z_ERRNO,
      Z_STREAM_ERROR: zlibConstants.Z_STREAM_ERROR,
      Z_DATA_ERROR: zlibConstants.Z_DATA_ERROR,
      Z_MEM_ERROR: zlibConstants.Z_MEM_ERROR,
      Z_BUF_ERROR: zlibConstants.Z_BUF_ERROR,
      Z_VERSION_ERROR: zlibConstants.Z_VERSION_ERROR,
    },
    gzipSync,
    gunzipSync,
    deflateSync,
    inflateSync,
    deflateRawSync,
    inflateRawSync,
    unzipSync,
    brotliDecompressSync,
    brotliCompressSync: () => brotliUnsupported('brotliCompressSync'),
    createBrotliCompress: () => brotliUnsupported('createBrotliCompress'),
    crc32: (data: Uint8Array | string, value = 0): number => crc32(toBytes(data), value),
    gzip: cbify(gzipSync),
    gunzip: cbify(gunzipSync),
    deflate: cbify(deflateSync),
    inflate: cbify(inflateSync),
    deflateRaw: cbify(deflateRawSync),
    inflateRaw: cbify(inflateRawSync),
    unzip: cbify(unzipSync),
    brotliDecompress: cbify(brotliDecompressSync),
  };
}

/** Builds the callback form of a codec, delivered on a macrotask (never synchronously). */
function cbify(
  fn: (data: Uint8Array | string, opts?: ZlibOptions) => Uint8Array,
): (data: Uint8Array | string, optsOrCb: ZlibOptions | Cb, maybeCb?: Cb) => void {
  return (data, optsOrCb, maybeCb) => {
    const hasOpts = typeof optsOrCb !== 'function';
    const cb = (hasOpts ? maybeCb : optsOrCb) as Cb | undefined;
    if (!cb) {
      const err = new TypeError('The "callback" argument must be of type function');
      (err as TypeError & { code: string }).code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    const opts = hasOpts ? (optsOrCb as ZlibOptions) : undefined;
    later(() => {
      try {
        cb(null, fn(data, opts));
      } catch (err) {
        cb(err as Error);
      }
    });
  };
}

/** zlib's callback shape. */
type Cb = (err: Error | null, out?: Uint8Array) => void;

/** CRC-32 (IEEE 802.3), as `zlib.crc32` returns. */
export function crc32(bytes: Uint8Array, seed = 0): number {
  let crc = (seed ^ 0xffff_ffff) >>> 0;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff]!;
  return (crc ^ 0xffff_ffff) >>> 0;
}

/** Precomputed CRC-32 table (IEEE polynomial 0xEDB88320). */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb8_8320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();
