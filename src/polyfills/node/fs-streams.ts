/**
 * `fs.createReadStream` / `fs.createWriteStream` (10 §4, S6.2).
 *
 * These are the two `fs` entry points that matter most for real packages (tar extraction, static file
 * servers, log rotation), and they are the reason `fs` needs the stream classes at all.
 *
 * **Reads** go through `WorkerVFS.readFile`, which serves from `SharedVFSReader` with no message
 * (07 §3.2), then slice into `highWaterMark` chunks. That is not a streaming read of the volume —
 * the whole file is already resident in shared memory, so copying it in 64 KiB pieces would add
 * nothing but latency. The chunked delivery still gives the caller backpressure and Node's event
 * order, which is what code actually depends on.
 *
 * **Writes** append through the `SyncChannel`, so each `_write` blocks briefly. Data is buffered
 * until `highWaterMark` accumulates, which keeps a `file.write(small)` loop from posting thousands of
 * tiny ops.
 */
import { Readable, Writable } from 'readable-stream';
import { novaError } from '../../shared/errors';
import type { FsCore } from './fs-core';

/** Node's default `fs` stream chunk size (10 §4). */
export const FS_STREAM_CHUNK_BYTES = 64 * 1024;

/** Options for `createReadStream`. */
export interface ReadStreamOptions {
  flags?: string;
  mode?: number;
  start?: number;
  end?: number;
  highWaterMark?: number;
  encoding?: string | null;
  autoClose?: boolean;
}

/** Options for `createWriteStream`. */
export interface WriteStreamOptions {
  flags?: string;
  mode?: number;
  start?: number;
  highWaterMark?: number;
  encoding?: string | null;
  autoClose?: boolean;
}

/** The minimal `Readable`/`Writable` surface this module sets up. */
interface ReadableLike {
  push(chunk: Uint8Array | null): boolean;
  on(event: string, fn: (...a: unknown[]) => void): unknown;
  destroyed?: boolean;
  destroy(err?: Error): void;
  emit(event: string, ...args: unknown[]): boolean;
}

/**
 * `fs.createReadStream(path[, options])`.
 *
 * `start`/`end` are **inclusive** byte positions, as Node documents. The stream emits `open` with the
 * descriptor, then `data` chunks, then `end` and `close`.
 */
export function createReadStream(core: FsCore, path: string, options: ReadStreamOptions = {}): Readable {
  const highWaterMark = options.highWaterMark ?? FS_STREAM_CHUNK_BYTES;
  const encoding = options.encoding ?? null;
  const autoClose = options.autoClose ?? true;

  let position = options.start ?? 0;
  const end = options.end ?? Infinity;
  let content: Uint8Array | null = null;
  let emittedClose = false;

  const stream = new Readable({
    highWaterMark,
    ...(encoding ? { encoding } : {}),
    read(this: ReadableLike): void {
      try {
        // Opened lazily on the first `read()`, so constructing a stream cannot throw synchronously —
        // Node reports open failures as an `error` event, and callers rely on that.
        if (content === null) {
          const fd = core.openSync(path, options.flags ?? 'r', options.mode);
          stream.emit('open', fd);
          // `fd` is intentionally left open: `autoClose` closes it on end/destroy below.
          content = core.readFileSync(path);
          if (autoClose) {
            // A `close` event is expected even though the read is from shared memory.
            stream.on('end', () => {
              core.closeSync(fd);
              if (!emittedClose) {
                emittedClose = true;
                stream.emit('close');
              }
            });
          }
        }
        if (position > end || position >= (content as Uint8Array).byteLength) {
          this.push(null);
          return;
        }
        const stop = Math.min(position + highWaterMark, end + 1, (content as Uint8Array).byteLength);
        const chunk = (content as Uint8Array).subarray(position, stop);
        position = stop;
        this.push(chunk);
      } catch (err) {
        stream.destroy(err as Error);
      }
    },
  });
  return stream;
}

/**
 * `fs.createWriteStream(path[, options])`.
 *
 * Writes are buffered to `highWaterMark` and flushed as one `vfs-op write`, so a caller writing many
 * small strings does not post an op per call. `flags: 'a'` (the default) appends; `'w'` truncates
 * once, on the first write.
 */
export function createWriteStream(core: FsCore, path: string, options: WriteStreamOptions = {}): Writable {
  const highWaterMark = options.highWaterMark ?? FS_STREAM_CHUNK_BYTES;
  const flags = options.flags ?? 'a';
  const autoClose = options.autoClose ?? true;
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let bytesWritten = 0;
  let fd = -1;

  // Open **synchronously**: `flags: 'w'` truncates, and if that happened later (on a microtask) it
  // would land *after* the first flush and wipe what was just written. Node also truncates at open
  // time, so this matches its ordering; only the `open` *event* is deferred.
  try {
    fd = core.openSync(path, flags, options.mode);
  } catch (err) {
    // Surface on the next tick so callers can attach an `error` listener first, as Node does.
    queueMicrotask(() => stream.emit('error', err));
  }

  /** Flushes the buffered chunks in one op. */
  const flush = (): void => {
    if (pendingBytes === 0) return;
    const total = new Uint8Array(pendingBytes);
    let at = 0;
    for (const chunk of pending) {
      total.set(chunk, at);
      at += chunk.byteLength;
    }
    pending = [];
    pendingBytes = 0;
    // The descriptor was opened above, so `w` has already truncated: every write appends from here.
    core.writeFileSync(path, total, { flag: 'a' });
    bytesWritten += total.byteLength;
  };

  const stream = new Writable({
    highWaterMark,
    ...(options.encoding ? { defaultEncoding: options.encoding } : {}),
    write(this: unknown, chunk: Uint8Array | string, _encoding: string, cb: (err?: Error | null) => void): void {
      try {
        const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
        pending.push(bytes);
        pendingBytes += bytes.byteLength;
        if (pendingBytes >= highWaterMark) flush();
        cb();
      } catch (err) {
        cb(err as Error);
      }
    },
    final(cb: (err?: Error | null) => void): void {
      try {
        flush();
        stream.emit('close');
        cb();
      } catch (err) {
        cb(err as Error);
      }
    },
    destroy(err: Error | null, cb: (err?: Error | null) => void): void {
      pending = [];
      pendingBytes = 0;
      if (autoClose && fd !== -1) {
        try {
          core.closeSync(fd);
        } catch {
          // Already closed.
        }
        fd = -1;
      }
      cb(err);
    },
  });

  /**
   * `bytesWritten` and `path` are documented properties packages read (e.g. to log progress), so they
   * are exposed as getters rather than left undefined.
   */
  Object.defineProperties(stream, {
    bytesWritten: { get: () => bytesWritten, enumerable: true },
    path: { get: () => path, enumerable: true },
    pending: { get: () => pendingBytes > 0, enumerable: true },
  });

  // The `open` event still arrives on the next tick, as Node does, so listeners can be attached first.
  if (fd !== -1) queueMicrotask(() => stream.emit('open', fd));

  return stream;
}

/**
 * `fs.promises.FileHandle.createReadStream` / `createWriteStream`.
 *
 * Same implementation, but the descriptor already exists, so the open step is skipped. Implemented
 * for the promise API's documented surface; a `FileHandle` stream reads from the handle's path.
 */
export function streamForHandle(
  core: FsCore,
  handlePath: string,
  kind: 'read' | 'write',
  opts: ReadStreamOptions | WriteStreamOptions = {},
): Readable | Writable {
  if (kind === 'read') return createReadStream(core, handlePath, opts as ReadStreamOptions);
  return createWriteStream(core, handlePath, opts as WriteStreamOptions);
}

/** The loud error for `fs.promises.open()` on a path the VFS cannot reach in degraded mode. */
export function streamUnavailable(path: string): Error {
  return novaError(
    'ERR_SYNC_UNAVAILABLE',
    { api: 'createWriteStream', hint: 'the browser has no SharedArrayBuffer, so writes cannot be streamed synchronously' },
    { path },
  );
}
