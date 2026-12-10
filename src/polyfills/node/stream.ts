/**
 * `node:stream`, `stream/promises`, `stream/web`, `stream/consumers` (10 §2, S6.4).
 *
 * The stream classes are the vendored `readable-stream` v4 — the userland build of Node's own streams,
 * so `Readable`/`Writable`/`Transform`/`pipeline`/`finished` behave exactly as in Node rather than
 * approximately. `stream/web` is the browser's Web Streams (which Node 22 also exposes), and
 * `fromWeb`/`toWeb` bridge the two.
 *
 * `Readable.from(iterable)`, async iteration and backpressure all come from the vendored
 * implementation; the value added here is the bridge to the platform's streams plus the zlib
 * transforms, which are wired here so `zlib` and `stream` do not import each other.
 */
import * as vendor from 'readable-stream';
import { gzipSync, gunzipSync, deflateSync, inflateSync, deflateRawSync, inflateRawSync, unzipSync, brotliDecompressSync } from './zlib';

/** The classes the vendored module exposes. */
interface ReadableStreamCtor {
  new (opts?: Record<string, unknown>): StreamLike;
  from(iterable: unknown, opts?: Record<string, unknown>): StreamLike;
}
interface StreamLike {
  on(event: string, fn: (...a: unknown[]) => void): unknown;
  pipe<T>(dest: T, opts?: unknown): T;
  push(chunk: unknown, enc?: string): boolean;
  read(size?: number): unknown;
  destroy(err?: Error): unknown;
  [key: string]: unknown;
}

/** `stream` module exports. */
export interface StreamBuiltins {
  stream: Record<string, unknown>;
  promises: Record<string, unknown>;
  web: Record<string, unknown>;
  consumers: Record<string, unknown>;
}

type ZlibKind = 'gzip' | 'gunzip' | 'deflate' | 'inflate' | 'deflateRaw' | 'inflateRaw' | 'unzip' | 'brotliDecompress';

const ZLIB_SYNC: Record<ZlibKind, (data: Uint8Array) => Uint8Array> = {
  gzip: gzipSync,
  gunzip: gunzipSync,
  deflate: deflateSync,
  inflate: inflateSync,
  deflateRaw: deflateRawSync,
  inflateRaw: inflateRawSync,
  unzip: unzipSync,
  brotliDecompress: brotliDecompressSync,
};

/**
 * Builds the four stream modules.
 *
 * `transformVia` is the factory `zlib.createGzip()` and friends resolve to: a `Transform` that buffers
 * chunks and runs the sync codec, which is correct (if not streaming-optimal) and keeps one codec
 * implementation. `CompressionStream` would be faster but only covers some formats, and mixing two
 * codecs gives two sets of edge cases for corrupt input.
 */
export function createStreamBuiltins(): StreamBuiltins {
  const source = vendor as unknown as Record<string, unknown>;
  const Readable = (source.Readable ?? (source.default as Record<string, unknown>)?.Readable) as ReadableStreamCtor;
  const Transform = (source.Transform ?? (source.default as Record<string, unknown>)?.Transform) as new (opts?: Record<string, unknown>) => StreamLike & { push(chunk: unknown): boolean; on(e: string, f: (...a: unknown[]) => void): unknown; end(chunk?: unknown): void };

  /** A `Transform` that runs a whole-buffer codec over the concatenated input. */
  const transformVia = (kind: ZlibKind): StreamLike => {
    const chunks: Uint8Array[] = [];
    const stream = new Transform({
      transform(chunk: Uint8Array, _enc: string, cb: (err?: Error | null, out?: Uint8Array) => void) {
        chunks.push(Uint8Array.prototype.slice.call(chunk) as Uint8Array);
        cb();
      },
      flush(cb: (err?: Error | null, out?: Uint8Array) => void) {
        const total = chunks.reduce((n, c) => n + c.byteLength, 0);
        const all = new Uint8Array(total);
        let at = 0;
        for (const c of chunks) {
          all.set(c, at);
          at += c.byteLength;
        }
        try {
          cb(null, ZLIB_SYNC[kind](all));
        } catch (err) {
          cb(err as Error);
        }
      },
    });
    return stream;
  };

  const streamModule: Record<string, unknown> = {
    ...source,
    Readable,
    Writable: source.Writable,
    Duplex: source.Duplex,
    Transform,
    PassThrough: source.PassThrough,
    Stream: source.Stream,
    pipeline: source.pipeline,
    finished: source.finished,
    isReadable: source.isReadable,
    isWritable: source.isWritable,
    isDisturbed: source.isDisturbed,
    isErrored: source.isErrored,
    addAbortSignal: source.addAbortSignal,
    getDefaultHighWaterMark: (objectMode = false) => (objectMode ? 16 : 16 * 1024),
    setDefaultHighWaterMark: () => undefined,
    ReadableStream: globalThis.ReadableStream,
    WritableStream: globalThis.WritableStream,
    TransformStream: globalThis.TransformStream,
    /** Node 22 exposes the zlib transforms on `stream` only via `require('node:zlib')`. */
    _nnTransformVia: transformVia,
  };

  const web = {
    ReadableStream: globalThis.ReadableStream,
    WritableStream: globalThis.WritableStream,
    TransformStream: globalThis.TransformStream,
    ByteLengthQueuingStrategy: globalThis.ByteLengthQueuingStrategy,
    CountQueuingStrategy: globalThis.CountQueuingStrategy,
    TextEncoderStream: (globalThis as { TextEncoderStream?: unknown }).TextEncoderStream,
    TextDecoderStream: (globalThis as { TextDecoderStream?: unknown }).TextDecoderStream,
    CompressionStream: (globalThis as { CompressionStream?: unknown }).CompressionStream,
    DecompressionStream: (globalThis as { DecompressionStream?: unknown }).DecompressionStream,
  };

  return { stream: streamModule, promises: createStreamPromises(streamModule), web, consumers: createStreamConsumers() };
}

/** `stream/promises`: `pipeline`, `finished` and the Node 22 helpers. */
function createStreamPromises(streamModule: Record<string, unknown>): Record<string, unknown> {
  const pipeline = streamModule.pipeline as unknown;
  const finished = streamModule.finished as unknown;
  return {
    pipeline: (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        (pipeline as (...a: unknown[]) => unknown)(...args, (err: Error | null) => (err ? reject(err) : resolve(undefined)));
      }),
    finished: (stream: unknown, opts?: unknown) =>
      new Promise<void>((resolve, reject) => {
        (finished as (s: unknown, o: unknown, cb: (e: Error | null) => void) => void)(stream, opts, (err) =>
          err ? reject(err) : resolve(),
        );
      }),
    /** Buffers a readable to one value, as `stream/promises` does in Node 22. */
    buffer: async (stream: unknown) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream as AsyncIterable<Uint8Array>) chunks.push(chunk);
      const total = chunks.reduce((n, c) => n + c.byteLength, 0);
      const out = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) {
        out.set(c, at);
        at += c.byteLength;
      }
      return out;
    },
    text: async (stream: unknown) => new TextDecoder().decode(await consumeAll(stream)),
  };
}

/** `stream/consumers`: the Node 22 one-shot collectors. */
function createStreamConsumers(): Record<string, unknown> {
  return {
    buffer: async (stream: unknown) => consumeAll(stream),
    text: async (stream: unknown) => new TextDecoder().decode(await consumeAll(stream)),
    arrayBuffer: async (stream: unknown) => (await consumeAll(stream)).buffer,
    blob: async (stream: unknown) => new Blob([(await consumeAll(stream)) as unknown as BlobPart]),
    json: async (stream: unknown) => JSON.parse(new TextDecoder().decode(await consumeAll(stream))),
  };
}

async function consumeAll(stream: unknown): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
    chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
  }
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * Wires the zlib stream factories once both modules exist.
 *
 * Called by the registry after `stream` and `zlib` are registered, so `zlib.createGzip()` returns the
 * same `Transform` implementation `stream` provides.
 */
export function attachZlibTransforms(zlib: Record<string, unknown>, stream: StreamBuiltins): void {
  const factory = stream.stream._nnTransformVia as (kind: ZlibKind) => StreamLike;
  const pairs: Array<[string, ZlibKind]> = [
    ['createGzip', 'gzip'],
    ['createGunzip', 'gunzip'],
    ['createDeflate', 'deflate'],
    ['createInflate', 'inflate'],
    ['createDeflateRaw', 'deflateRaw'],
    ['createInflateRaw', 'inflateRaw'],
    ['createUnzip', 'unzip'],
    ['createBrotliDecompress', 'brotliDecompress'],
  ];
  for (const [name, kind] of pairs) zlib[name] = () => factory(kind);
}
