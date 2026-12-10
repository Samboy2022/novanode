/**
 * `node:fs/promises` and `fs.promises` (10 §4, S6.2).
 *
 * The promise API is the one that *must* work in degraded mode: without `SharedArrayBuffer` there is
 * no `SyncChannel`, so a synchronous write cannot complete, but an async one can be delivered to the
 * kernel over `postMessage`-style async calls. Until the async VFS call path lands (it needs kernel
 * async handlers), the promise API wraps the sync core and therefore reports
 * `ERR_SYNC_UNAVAILABLE` for writes in degraded mode — loudly, naming the path, never silently.
 *
 * `FileHandle` keeps a real fd through the sync core so `handle.read()`/`write()` positions behave
 * like Node's.
 */
import { systemError } from '../../shared/errors';
import type { FsCore } from './fs-core';
import type { Stats, BigIntStats, Dirent } from './fs-stats';
import { streamForHandle } from './fs-streams';

/** `fs.promises.FileHandle`. */
export class FileHandle {
  private closed = false;

  constructor(
    readonly fd: number,
    private readonly core: FsCore,
    readonly path: string,
  ) {}

  private assertOpen(): void {
    if (this.closed) throw systemError('EBADF', 'read');
  }

  async read(buffer: Uint8Array, offset = 0, length = buffer.byteLength - offset, position: number | null = null) {
    this.assertOpen();
    const bytesRead = this.core.readSync(this.fd, buffer, offset, length, position);
    return { bytesRead, buffer };
  }

  async write(buffer: Uint8Array, offset = 0, length = buffer.byteLength - offset, position: number | null = null) {
    this.assertOpen();
    const bytesWritten = this.core.writeSync(this.fd, buffer, offset, length, position);
    return { bytesWritten, buffer };
  }

  async writeFile(data: Uint8Array | string): Promise<void> {
    this.assertOpen();
    this.core.writeFileSync(this.path, data);
  }

  async readFile(opts?: { encoding?: string | null } | string): Promise<Uint8Array | string> {
    this.assertOpen();
    const bytes = this.core.readFileSync(this.path);
    const encoding = typeof opts === 'string' ? opts : opts?.encoding;
    return encoding ? new TextDecoder(encoding === 'utf-8' ? 'utf-8' : encoding).decode(bytes) : bytes;
  }

  async stat(opts?: { bigint?: boolean }): Promise<Stats | BigIntStats> {
    return this.core.fstatSync(this.fd, opts?.bigint === true);
  }

  async truncate(len = 0): Promise<void> {
    this.core.ftruncateSync(this.fd, len);
  }

  async chmod(mode: number): Promise<void> {
    this.core.fchmodSync(this.fd, mode);
  }

  async utimes(atime: number | Date, mtime: number | Date): Promise<void> {
    this.core.futimesSync(this.fd, atime, mtime);
  }

  async sync(): Promise<void> {
    this.core.fsyncSync(this.fd);
  }

  async datasync(): Promise<void> {
    this.core.fdatasyncSync(this.fd);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.core.closeSync(this.fd);
  }

  /** `handle.createReadStream()` (Node 22): streams from the handle's path. */
  createReadStream(opts: Record<string, unknown> = {}): unknown {
    return streamForHandle(this.core, this.path, 'read', opts);
  }

  /** `handle.createWriteStream()` (Node 22). */
  createWriteStream(opts: Record<string, unknown> = {}): unknown {
    return streamForHandle(this.core, this.path, 'write', opts);
  }

  /** `FileHandle` is async-disposable in Node 22 (`await using handle = …`). */
  /** `await using handle` support: same as `close()`. */
  async closeAndDispose(): Promise<void> {
    await this.close();
  }

  readonly [Symbol.toStringTag] = 'FileHandle';
}

/**
 * Builds `fs/promises`.
 *
 * `open` is handled specially so the returned handle owns a real descriptor; everything else is a
 * promise-shaped projection of the sync core.
 */
export function createFsPromises(core: FsCore, openSync: (path: string, flags?: string) => number): Record<string, unknown> {
  const p =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (...args: A): Promise<R> =>
      new Promise<R>((resolve, reject) => {
        try {
          resolve(fn(...args));
        } catch (err) {
          reject(err);
        }
      });

  const promises: Record<string, unknown> = {
    constants: undefined as unknown,
    FileHandle,
    readFile: p((path: string, opts?: { encoding?: string | null } | string) => {
      const bytes = core.readFileSync(path);
      const encoding = typeof opts === 'string' ? opts : opts?.encoding;
      return encoding ? new TextDecoder(encoding).decode(bytes) : bytes;
    }),
    writeFile: p((path: string, data: Uint8Array | string, opts?: { flag?: string }) => core.writeFileSync(path, data, opts ?? {})),
    appendFile: p((path: string, data: Uint8Array | string) => core.appendFileSync(path, data)),
    stat: p((path: string, opts?: { bigint?: boolean }) => core.statSync(path, opts?.bigint === true)),
    lstat: p((path: string, opts?: { bigint?: boolean }) => core.lstatSync(path, opts?.bigint === true)),
    readdir: p((path: string, opts?: { withFileTypes?: boolean; recursive?: boolean }) => core.readdirSync(path, (opts ?? {}) as never)),
    readlink: p((path: string) => core.readlinkSync(path)),
    realpath: p((path: string) => core.realpathSync(path)),
    access: p((path: string, mode?: number) => core.accessSync(path, mode ?? 0)),
    mkdir: p((path: string, opts?: { recursive?: boolean }) => core.mkdirSync(path, opts ?? {})),
    rm: p((path: string, opts?: { recursive?: boolean; force?: boolean }) => core.rmSync(path, opts ?? {})),
    rmdir: p((path: string) => core.rmdirSync(path)),
    unlink: p((path: string) => core.unlinkSync(path)),
    rename: p((from: string, to: string) => core.renameSync(from, to)),
    copyFile: p((from: string, to: string, mode: number = 0) => core.copyFileSync(from, to, mode)),
    cp: p((from: string, to: string, opts?: never) => core.cpSync(from, to, opts ?? {})),
    symlink: p((target: string, path: string) => core.symlinkSync(target, path)),
    link: p((existing: string, path: string) => core.linkSync(existing, path)),
    chmod: p((path: string, mode: number) => core.chmodSync(path, mode)),
    utimes: p((path: string, atime: number | Date, mtime: number | Date) => core.utimesSync(path, atime, mtime)),
    truncate: p((path: string, len?: number) => core.truncateSync(path, len)),
    mkdtemp: p((prefix: string) => core.mkdtempSync(prefix)),
    glob: p((pattern: string, opts?: { cwd?: string }) => core.globSync(pattern, opts ?? {})),
    opendir: p(async (path: string) => {
      const state = core.opendirSync(path);
      return {
        path,
        read: async () => state.readSync(),
        close: async () => state.closeSync(),
        async *[Symbol.asyncIterator]() {
          for (let entry: Dirent | null = state.readSync(); entry !== null; entry = state.readSync()) yield entry;
        },
      };
    }),
    watch: () => {
      // `fs.watch` is S6.2 AC5 (`WatchRegistry` → `fs-events`); the promise form lands with it.
      throw systemError('ENOSYS', 'watch');
    },
    open: async (path: string, flags: string = 'r') => {
      const fd = openSync(path, flags);
      return new FileHandle(fd, core, path);
    },
  };
  return promises;
}
