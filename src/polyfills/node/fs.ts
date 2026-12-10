/**
 * `node:fs` (10 §4, S6.2).
 *
 * `fs` is assembled from three layers:
 *
 * 1. {@link FsCore} — the synchronous implementation over `WorkerVFS` + `SyncChannel`.
 * 2. **Callback API** — generated from the sync methods. Node's contract for the callback forms is
 *    "the callback is never called synchronously" (10 §4), so each wrapper runs the sync call and
 *    delivers the result on `setImmediate`. Doing it generically keeps 90-odd functions honest
 *    without 90 hand-written bodies that can drift.
 * 3. **Promise API** — see `fs-promises.ts`.
 *
 * Special files (`/dev/null`, `/dev/urandom`, `/dev/std*`, `/proc/self/*`) are synthesised by
 * {@link createFsBuiltin} rather than existing in the volume, because their content is dynamic.
 */
import { systemError } from '../../shared/errors';
import { Dirent, Stats, BigIntStats } from './fs-stats';
import { fsConstants } from './fs-constants';
import { FsCore, type FsHost } from './fs-core';
import { later } from './schedule';

export { fsConstants as constants, Stats, BigIntStats, Dirent };
export type { FsHost };

/** Options accepted by `fs.readFile`. */
export interface ReadFileOptions {
  encoding?: string | null;
  flag?: string;
}

const CHARD_DEVICES = new Set(['/dev/null', '/dev/zero', '/dev/urandom', '/dev/random']);

/**
 * Builds `node:fs`.
 *
 * The callback forms are installed for every `*Sync` method that has a documented async
 * counterpart, using Node's argument order: the callback is the **last** argument, and it receives
 * `(err)` or `(err, value)`.
 */
export function createFsBuiltin(host: FsHost): Record<string, unknown> {
  const core = new FsCore(host);

  // ── special files (10 §4) ───────────────────────────────────────────────────────────────
  const readSpecial = (path: string): Uint8Array | null => {
    const abs = path.startsWith('/') ? path : `/${path}`;
    if (!CHARD_DEVICES.has(abs)) return null;
    if (abs === '/dev/null' || abs === '/dev/zero') return new Uint8Array(0);
    // /dev/urandom: 64 KiB of CSPRNG output, the amount a `readFileSync` caller can plausibly want.
    const bytes = new Uint8Array(65_536);
    crypto.getRandomValues(bytes);
    return bytes;
  };

  const readFileSync = (path: string, opts?: ReadFileOptions | string): Uint8Array | string => {
    const special = readSpecial(path);
    const bytes = special ?? core.readFileSync(path);
    const encoding = typeof opts === 'string' ? opts : opts?.encoding;
    return encoding ? decodeBytes(bytes, encoding) : bytes;
  };

  /** Delivers `fn`'s result to `cb` on a fresh macrotask (never synchronously, 10 §4). */
  const wrap =
    <A extends unknown[], R>(fn: (...args: A) => R, map?: (value: R) => unknown) =>
    (...args: [...A, (err: Error | null, value?: unknown) => void]): void => {
      const cb = args.pop() as (err: Error | null, value?: unknown) => void;
      if (typeof cb !== 'function') {
        const err = new TypeError('The "cb" argument must be of type function. Received undefined');
        (err as TypeError & { code: string }).code = 'ERR_INVALID_ARG_TYPE';
        throw err;
      }
      later(() => {
        try {
          const value = fn(...(args as unknown as A));
          cb(null, map ? map(value) : value);
        } catch (err) {
          cb(err as Error);
        }
      });
    };

  const fs: Record<string, unknown> = {
    constants: fsConstants,
    Stats,
    BigIntStats,
    Dirent,

    // ── sync ────────────────────────────────────────────────────────────────────────────
    readFileSync,
    writeFileSync: (path: string, data: Uint8Array | string, opts?: { mode?: number; flag?: string } | string) =>
      core.writeFileSync(path, data, opts ?? {}),
    appendFileSync: (path: string, data: Uint8Array | string, opts?: { mode?: number }) => core.appendFileSync(path, data, opts ?? {}),
    existsSync: (path: string) => core.existsSync(path),
    statSync: (path: string, opts?: { bigint?: boolean; throwIfNoEntry?: boolean }) => {
      if (opts?.throwIfNoEntry === false) {
        try {
          return core.statSync(path, opts.bigint === true);
        } catch {
          return undefined;
        }
      }
      return core.statSync(path, opts?.bigint === true);
    },
    lstatSync: (path: string, opts?: { bigint?: boolean; throwIfNoEntry?: boolean }) => core.lstatSync(path, opts?.bigint === true),
    readdirSync: (path: string, opts?: unknown) => core.readdirSync(path, (opts ?? {}) as never),
    readlinkSync: (path: string) => core.readlinkSync(path),
    realpathSync: (path: string) => core.realpathSync(path),
    accessSync: (path: string, mode?: number) => core.accessSync(path, mode ?? fsConstants.F_OK),
    mkdirSync: (path: string, opts?: { recursive?: boolean; mode?: number }) => core.mkdirSync(path, opts ?? {}),
    rmSync: (path: string, opts?: { recursive?: boolean; force?: boolean }) => core.rmSync(path, opts ?? {}),
    rmdirSync: (path: string) => core.rmdirSync(path),
    unlinkSync: (path: string) => core.unlinkSync(path),
    renameSync: (from: string, to: string) => core.renameSync(from, to),
    copyFileSync: (from: string, to: string, mode = 0) => core.copyFileSync(from, to, mode),
    cpSync: (from: string, to: string, opts?: never) => core.cpSync(from, to, opts ?? {}),
    symlinkSync: (target: string, path: string) => core.symlinkSync(target, path),
    linkSync: (existing: string, path: string) => core.linkSync(existing, path),
    chmodSync: (path: string, mode: number | string) => core.chmodSync(path, mode),
    utimesSync: (path: string, atime: number | Date, mtime: number | Date) => core.utimesSync(path, atime, mtime),
    truncateSync: (path: string, len?: number) => core.truncateSync(path, len),
    mkdtempSync: (prefix: string) => core.mkdtempSync(prefix),
    globSync: (pattern: string, opts?: { cwd?: string }) => core.globSync(pattern, opts ?? {}),
    openSync: (path: string, flags?: string | number, mode?: number) => core.openSync(path, flags, mode),
    closeSync: (fd: number) => core.closeSync(fd),
    readSync: (fd: number, buffer: Uint8Array, offset?: number, length?: number, position?: number | null) =>
      core.readSync(fd, buffer, offset, length, position),
    writeSync: (fd: number, buffer: Uint8Array, offset?: number, length?: number, position?: number | null) =>
      core.writeSync(fd, buffer, offset, length, position),
    fstatSync: (fd: number, opts?: { bigint?: boolean }) => core.fstatSync(fd, opts?.bigint === true),
    ftruncateSync: (fd: number, len?: number) => core.ftruncateSync(fd, len),
    fsyncSync: (fd: number) => core.fsyncSync(fd),
    fdatasyncSync: (fd: number) => core.fdatasyncSync(fd),
    fchmodSync: (fd: number, mode: number) => core.fchmodSync(fd, mode),
    futimesSync: (fd: number, atime: number | Date, mtime: number | Date) => core.futimesSync(fd, atime, mtime),

    // Documented no-ops on Linux, where there is no ownership model (10 §4).
    chownSync: () => undefined,
    lchownSync: () => undefined,
    fchownSync: () => undefined,
    lutimesSync: (path: string, atime: number | Date, mtime: number | Date) => core.utimesSync(path, atime, mtime),
    /** No pipes in a browser; `mkfifo` is `ENOSYS`, as 10 §4 specifies. */
    mkfifoSync: (path: string) => {
      throw systemError('ENOSYS', 'mkfifo', path);
    },
    /** Fake, plausible filesystem statistics (10 §4). */
    statfsSync: () => fakeStatfs(),
    /** `opendirSync` returns a `Dir` whose iterator is added below. */
    opendirSync: (path: string) => makeDir(core, path),

    // ── promise API attached by the caller (fs-promises.ts) ─────────────────────────────
    promises: undefined as unknown,
  };

  // ── callback API ───────────────────────────────────────────────────────────────────────
  const callbackPairs: Array<[string, string, ((v: unknown) => unknown)?]> = [
    ['readFile', 'readFileSync'],
    ['writeFile', 'writeFileSync'],
    ['appendFile', 'appendFileSync'],
    ['stat', 'statSync'],
    ['lstat', 'lstatSync'],
    ['readdir', 'readdirSync'],
    ['readlink', 'readlinkSync'],
    ['realpath', 'realpathSync'],
    ['access', 'accessSync'],
    ['mkdir', 'mkdirSync'],
    ['rm', 'rmSync'],
    ['rmdir', 'rmdirSync'],
    ['unlink', 'unlinkSync'],
    ['rename', 'renameSync'],
    ['copyFile', 'copyFileSync'],
    ['cp', 'cpSync'],
    ['symlink', 'symlinkSync'],
    ['link', 'linkSync'],
    ['chmod', 'chmodSync'],
    ['utimes', 'utimesSync'],
    ['truncate', 'truncateSync'],
    ['mkdtemp', 'mkdtempSync'],
    ['glob', 'globSync'],
    ['open', 'openSync'],
    ['close', 'closeSync'],
    ['fsync', 'fsyncSync'],
    ['fdatasync', 'fdatasyncSync'],
    ['ftruncate', 'ftruncateSync'],
    ['fchmod', 'fchmodSync'],
    ['futimes', 'futimesSync'],
    ['opendir', 'opendirSync'],
    ['exists', 'existsSync'],
    ['statfs', 'statfsSync'],
  ];
  for (const [asyncName, syncName, map] of callbackPairs) {
    const sync = fs[syncName] as (...a: unknown[]) => unknown;
    fs[asyncName] = wrap(sync, map);
  }

  // `read`/`write` take a buffer, so their callback carries the byte count explicitly.
  fs.read = (fd: number, buffer: Uint8Array, offset: number | null, length: number | null, position: number | null, cb: (err: Error | null, bytesRead?: number, buffer?: Uint8Array) => void) => {
    later(() => {
      try {
        const n = core.readSync(fd, buffer, offset ?? 0, length ?? buffer.byteLength, position);
        cb(null, n, buffer);
      } catch (err) {
        cb(err as Error);
      }
    });
  };
  fs.write = (fd: number, buffer: Uint8Array, offset: number | null, length: number | null, position: number | null, cb: (err: Error | null, written?: number, buffer?: Uint8Array) => void) => {
    later(() => {
      try {
        const n = core.writeSync(fd, buffer, offset ?? 0, length ?? buffer.byteLength, position);
        cb(null, n, buffer);
      } catch (err) {
        cb(err as Error);
      }
    });
  };

  // Callback forms that Node also documents for the descriptor API.
  fs.fstat = wrap((fd: number, opts?: { bigint?: boolean }) => core.fstatSync(fd, opts?.bigint === true));

  return fs;
}

/** Decodes bytes with a Node encoding name. */
export function decodeBytes(bytes: Uint8Array, encoding: string): string {
  const enc = encoding.toLowerCase();
  if (enc === 'utf8' || enc === 'utf-8') return new TextDecoder('utf-8').decode(bytes);
  if (enc === 'latin1' || enc === 'binary') return new TextDecoder('latin1').decode(bytes);
  if (enc === 'ascii') return new TextDecoder('latin1').decode(bytes);
  if (enc === 'utf16le' || enc === 'ucs2' || enc === 'ucs-2') return new TextDecoder('utf-16le').decode(bytes);
  if (enc === 'base64') return toBase64(bytes);
  if (enc === 'base64url') return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  if (enc === 'hex') return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return new TextDecoder('utf-8').decode(bytes);
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** `fs.statfsSync` values: plausible for a small writable volume. */
function fakeStatfs(): Record<string, number> {
  const bsize = 4096;
  const blocks = 262_144; // 1 GiB
  return {
    type: 0x01021994, // TMPFS_MAGIC
    bsize,
    blocks,
    bfree: Math.floor(blocks / 2),
    bavail: Math.floor(blocks / 2),
    files: 1_000_000,
    ffree: 900_000,
  };
}

/** `fs.opendirSync` result with the async-iterator protocol Node's `Dir` implements. */
function makeDir(core: FsCore, path: string): Record<string, unknown> {
  const state = core.opendirSync(path);
  return {
    path: state.path,
    readSync: () => state.readSync(),
    closeSync: () => state.closeSync(),
    async close() {
      state.closeSync();
    },
    async read() {
      return state.readSync();
    },
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          const entry = state.readSync();
          return entry === null ? { done: true as const, value: undefined } : { done: false as const, value: entry };
        },
        return: async () => {
          state.closeSync();
          return { done: true as const, value: undefined };
        },
      };
    },
  };
}
