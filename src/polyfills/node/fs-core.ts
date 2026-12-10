/**
 * Synchronous `fs` implementation over the worker's filesystem view (10 §4, S6.2).
 *
 * Reads go through {@link WorkerVFS}: the overlay (this process's own writes), then `SharedVFSReader`
 * with no messages (07 §3.2), then the lazy-FS cache. Writes go through the `SyncChannel` as a
 * `vfs-op`, because only the kernel's `MemoryVolume` may mutate the filesystem (golden rule 1).
 *
 * **File descriptors are per-process and live here**, not in the kernel's `FdTable`. `FdTable` is
 * already per-pid inside `ProcessManager`, so a worker-side table is equivalent for guest-visible
 * behaviour (independent positions per process, `EBADF` for a stale fd) and avoids a protocol round
 * trip on every `read()`. Deviation from 10 §4's "fd functions over kernel `FdTable`" is recorded in
 * `specs/10-NODE-POLYFILLS.md` §4.
 *
 * **Degraded mode**: with no `SharedArrayBuffer` there is no `SyncChannel`, so a *synchronous* write
 * throws `ERR_SYNC_UNAVAILABLE` naming the path (07 §3.4). Reads still work from the snapshot.
 */
import { novaError, systemError } from '../../shared/errors';
import { posix } from '../../shared/path';
import type { VfsOp } from '../../shared/vfs-types';
import type { SyncChannelClient } from '../../threading/sync-channel-client';
import type { WorkerDirent, WorkerStat, WorkerVFS } from '../../threading/worker-vfs';
import { BigIntStats, Dirent, Stats, kindOfMode } from './fs-stats';
import { fsConstants } from './fs-constants';
import { globToRegExp } from './glob';

/** What the fs polyfill needs from the worker. */
export interface FsHost {
  vfs: WorkerVFS;
  /** Absent in degraded mode (no `SharedArrayBuffer`). */
  sync?: SyncChannelClient | undefined;
  /** Current working directory. */
  cwd(): string;
}

/** An open file descriptor. */
interface OpenFile {
  path: string;
  flags: string;
  position: number;
  append: boolean;
  readable: boolean;
  writable: boolean;
  /** Buffered content for writes; flushed on every write for simplicity and durability. */
  stat: WorkerStat | null;
}

/** Parsed meaning of an open flag string. */
function parseFlags(flags: string): { readable: boolean; writable: boolean; append: boolean; create: boolean; exclusive: boolean; truncate: boolean } {
  switch (flags) {
    case 'r':
      return { readable: true, writable: false, append: false, create: false, exclusive: false, truncate: false };
    case 'rs':
    case 'sr':
      return { readable: true, writable: false, append: false, create: false, exclusive: false, truncate: false };
    case 'r+':
    case 'rs+':
    case 'sr+':
      return { readable: true, writable: true, append: false, create: false, exclusive: false, truncate: false };
    case 'w':
      return { readable: false, writable: true, append: false, create: true, exclusive: false, truncate: true };
    case 'wx':
    case 'xw':
      return { readable: false, writable: true, append: false, create: true, exclusive: true, truncate: true };
    case 'w+':
      return { readable: true, writable: true, append: false, create: true, exclusive: false, truncate: true };
    case 'wx+':
    case 'xw+':
      return { readable: true, writable: true, append: false, create: true, exclusive: true, truncate: true };
    case 'a':
    case 'as':
    case 'sa':
      return { readable: false, writable: true, append: true, create: true, exclusive: false, truncate: false };
    case 'ax':
    case 'xa':
      return { readable: false, writable: true, append: true, create: true, exclusive: true, truncate: false };
    case 'a+':
    case 'as+':
    case 'sa+':
      return { readable: true, writable: true, append: true, create: true, exclusive: false, truncate: false };
    case 'ax+':
    case 'xa+':
      return { readable: true, writable: true, append: true, create: true, exclusive: true, truncate: false };
    default: {
      const err = new TypeError(`The argument 'flags' is invalid. Received '${flags}'`);
      (err as TypeError & { code: string }).code = 'ERR_INVALID_ARG_VALUE';
      throw err;
    }
  }
}

const FIRST_FD = 3;
const MAX_FDS = 1024;

/**
 * Synchronous filesystem operations for one process.
 *
 * Every method takes the *caller-supplied* path (`cwd`-relative or absolute) and resolves it the way
 * Node does, so error messages carry the path the caller wrote, not the resolved one.
 */
export class FsCore {
  private readonly files = new Map<number, OpenFile>();

  constructor(private readonly host: FsHost) {}

  // ── helpers ────────────────────────────────────────────────────────────────────────────

  /** Resolves a caller path against the process cwd. */
  private abs(path: string): string {
    return posix.resolve(this.host.cwd(), path);
  }

  /** Throws `ERR_SYNC_UNAVAILABLE` in degraded mode, naming the API and the path. */
  private requireSync(api: string, path?: string): SyncChannelClient {
    const sync = this.host.sync;
    if (!sync) {
      throw novaError(
        'ERR_SYNC_UNAVAILABLE',
        {
          api,
          hint: 'the browser has no SharedArrayBuffer, so writes cannot complete synchronously; use the promise API',
        },
        path === undefined ? {} : { path },
      );
    }
    return sync;
  }

  /** Applies one VfsOp through the SyncChannel (the only writer is the kernel, golden rule 1). */
  private apply(op: VfsOp, api: string): void {
    const sync = this.requireSync(api, 'path' in op ? String(op.path) : undefined);
    sync.call({ kind: 'vfs-op', op });
  }

  // ── reads ──────────────────────────────────────────────────────────────────────────────

  readFileSync(path: string): Uint8Array {
    return this.host.vfs.readFile(path);
  }

  statSync(path: string, bigint = false): Stats | BigIntStats {
    const st = this.host.vfs.stat(path, true);
    return bigint ? new BigIntStats(st) : new Stats(st);
  }

  lstatSync(path: string, bigint = false): Stats | BigIntStats {
    const st = this.host.vfs.stat(path, false);
    return bigint ? new BigIntStats(st) : new Stats(st);
  }

  existsSync(path: string): boolean {
    return this.host.vfs.exists(path);
  }

  readdirSync(path: string): string[];
  readdirSync(path: string, opts: { withFileTypes: true }): Dirent[];
  readdirSync(path: string, opts: { withFileTypes?: false; recursive?: boolean; encoding?: string }): string[];
  readdirSync(path: string, opts: { withFileTypes?: boolean; recursive?: boolean } = {}): string[] | Dirent[] {
    const resolved = this.abs(path);
    const entries = this.host.vfs.readdir(path);
    if (opts.recursive) {
      // Node 22 `recursive: true` yields paths relative to the start directory, directories included.
      const out: string[] = [];
      const walk = (dir: string, prefix: string): void => {
        for (const e of this.host.vfs.readdir(dir)) {
          const rel = prefix ? `${prefix}/${e.name}` : e.name;
          out.push(rel);
          if (e.kind === 'dir') walk(posix.join(dir, e.name), rel);
        }
      };
      walk(resolved, '');
      return opts.withFileTypes ? out.map((rel) => direntFor(this.host.vfs, posix.join(resolved, rel), rel)) : out;
    }
    if (opts.withFileTypes) return entries.map((e: WorkerDirent) => new Dirent(e.name, e.kind, path));
    return entries.map((e: WorkerDirent) => e.name);
  }

  readlinkSync(path: string): string {
    return this.host.vfs.readlink(path);
  }

  realpathSync(path: string): string {
    return this.host.vfs.realpath(path);
  }

  accessSync(path: string, mode: number = fsConstants.F_OK): void {
    const st = this.host.vfs.stat(path, true);
    if (mode === fsConstants.F_OK) return;
    const perms = st.mode & 0o777;
    // uid/gid are always 1000 here, so the owner bits are the ones that apply.
    if ((mode & fsConstants.R_OK) !== 0 && (perms & 0o400) === 0) throw systemError('EACCES', 'access', path);
    if ((mode & fsConstants.W_OK) !== 0 && (perms & 0o200) === 0) throw systemError('EACCES', 'access', path);
    if ((mode & fsConstants.X_OK) !== 0 && (perms & 0o100) === 0) throw systemError('EACCES', 'access', path);
  }

  /** `fs.existsSync` is the only one that must never throw. */

  // ── writes ─────────────────────────────────────────────────────────────────────────────

  writeFileSync(path: string, data: Uint8Array | string, opts: { mode?: number; flag?: string } | string = {}): void {
    const options = typeof opts === 'string' ? { flag: opts } : opts;
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const flag = options.flag ?? 'w';
    const write: VfsOp = { op: 'write', path, data: bytes };
    if (flag === 'a') write.flag = 'a';
    else if (flag === 'wx' || flag === 'xw') write.flag = 'wx';
    if (options.mode !== undefined) write.mode = options.mode;
    this.apply(write, `write ${path}`);
  }

  appendFileSync(path: string, data: Uint8Array | string, opts: { mode?: number } = {}): void {
    this.writeFileSync(path, data, { ...opts, flag: 'a' });
  }

  mkdirSync(path: string, opts: { recursive?: boolean; mode?: number } = {}): string | undefined {
    const recursive = opts.recursive ?? false;
    const op: VfsOp = { op: 'mkdir', path, recursive };
    if (opts.mode !== undefined) op.mode = opts.mode;
    try {
      this.apply(op, `mkdir ${path}`);
    } catch (err) {
      // `recursive: true` is idempotent in Node, including on an existing directory.
      if (recursive && (err as { code?: string }).code === 'EEXIST') return undefined;
      throw err;
    }
    // Node returns the first directory created when `recursive` is set.
    return recursive ? this.firstCreated(path) : undefined;
  }

  private firstCreated(created: string): string | undefined {
    let candidate = created;
    let ancestor = posix.dirname(created);
    while (ancestor !== candidate && !this.host.vfs.exists(ancestor)) {
      candidate = ancestor;
      ancestor = posix.dirname(ancestor);
    }
    return candidate;
  }

  rmSync(path: string, opts: { recursive?: boolean; force?: boolean } = {}): void {
    try {
      this.apply({ op: 'rm', path, recursive: opts.recursive ?? false, force: opts.force ?? false }, `rm ${path}`);
    } catch (err) {
      // `force` swallows `ENOENT`, as in Node.
      if (opts.force && (err as { code?: string }).code === 'ENOENT') return;
      throw err;
    }
  }

  unlinkSync(path: string): void {
    this.apply({ op: 'rm', path, recursive: false, force: false }, `unlink ${path}`);
  }

  rmdirSync(path: string): void {
    this.apply({ op: 'rmdir', path }, `rmdir ${path}`);
  }

  renameSync(from: string, to: string): void {
    this.apply({ op: 'rename', from, to }, `rename ${from}`);
  }

  copyFileSync(from: string, to: string, mode: number = 0): void {
    if ((mode & fsConstants.COPYFILE_EXCL) !== 0 && this.host.vfs.exists(to)) {
      throw systemError('EEXIST', 'copyfile', to, from);
    }
    const data = this.host.vfs.readFile(from);
    this.writeFileSync(to, data);
  }

  cpSync(from: string, to: string, opts: { recursive?: boolean; force?: boolean; errorOnExist?: boolean; dereference?: boolean } = {}): void {
    const st = this.host.vfs.stat(from, !opts.dereference);
    if (st.kind === 'dir') {
      if (!opts.recursive) {
        const err = new Error(`Recursive option was not set, but '${from}' is a directory`);
        (err as Error & { code: string }).code = 'ERR_FS_EISDIR';
        throw err;
      }
      this.mkdirSync(to, { recursive: true });
      for (const entry of this.host.vfs.readdir(from)) {
        this.cpSync(posix.join(from, entry.name), posix.join(to, entry.name), opts);
      }
      return;
    }
    if (opts.errorOnExist && this.host.vfs.exists(to)) throw systemError('EEXIST', 'cp', to, from);
    if (!opts.force && this.host.vfs.exists(to)) return;
    this.writeFileSync(to, this.host.vfs.readFile(from));
  }

  symlinkSync(target: string, path: string): void {
    this.apply({ op: 'symlink', target, path }, `symlink ${path}`);
  }

  linkSync(existing: string, path: string): void {
    this.apply({ op: 'link', existing, path }, `link ${path}`);
  }

  chmodSync(path: string, mode: number | string): void {
    const bits = typeof mode === 'string' ? parseInt(mode, 8) : mode;
    this.apply({ op: 'chmod', path, mode: bits }, `chmod ${path}`);
  }

  utimesSync(path: string, atime: number | Date, mtime: number | Date): void {
    const toMs = (v: number | Date): number => (v instanceof Date ? v.getTime() : v * 1000);
    this.apply({ op: 'utimes', path, atimeMs: toMs(atime), mtimeMs: toMs(mtime) }, `utimes ${path}`);
  }

  truncateSync(path: string, len = 0): void {
    this.apply({ op: 'truncate', path, len }, `truncate ${path}`);
  }

  /** `mkdtemp`: six random characters, as Node appends. */
  mkdtempSync(prefix: string): string {
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    for (let attempt = 0; attempt < 100; attempt++) {
      let suffix = '';
      for (let i = 0; i < 6; i++) suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
      const dir = `${prefix}${suffix}`;
      try {
        this.mkdirSync(dir, { recursive: false });
        return dir;
      } catch (err) {
        if ((err as { code?: string }).code !== 'EEXIST') throw err;
      }
    }
    throw systemError('EEXIST', 'mkdtemp', prefix);
  }

  /** `opendir` returns a `Dir`; the async iterator is assembled by the caller. */
  opendirSync(path: string): { path: string; readSync(): Dirent | null; closeSync(): void; entries: Dirent[]; index: number } {
    const entries = this.readdirSync(path, { withFileTypes: true }) as Dirent[];
    const state = {
      path,
      entries,
      index: 0,
      readSync(): Dirent | null {
        return state.entries[state.index++] ?? null;
      },
      closeSync(): void {
        state.entries = [];
      },
    };
    return state;
  }

  /** `fs.globSync` (Node 22). */
  globSync(pattern: string, opts: { cwd?: string; exclude?: (path: string) => boolean } = {}): string[] {
    const root = this.abs(opts.cwd ?? '.');
    const regexp = globToRegExp(pattern);
    const out: string[] = [];
    const walk = (dir: string, rel: string): void => {
      let entries: WorkerDirent[];
      try {
        entries = this.host.vfs.readdir(dir);
      } catch {
        return;
      }
      for (const e of entries) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (regexp.test(childRel) && !opts.exclude?.(posix.join(dir, e.name))) out.push(childRel);
        if (e.kind === 'dir') walk(posix.join(dir, e.name), childRel);
      }
    };
    walk(root, '');
    return out;
  }

  // ── descriptors ────────────────────────────────────────────────────────────────────────

  openSync(path: string, flags: string | number = 'r', mode = 0o666): number {
    const flagString = typeof flags === 'number' ? flagsToString(flags) : flags;
    const f = parseFlags(flagString);
    const exists = this.host.vfs.exists(path);
    if (f.exclusive && exists) throw systemError('EEXIST', 'open', path);
    if (!exists && !f.create) {
      // Let the VFS produce Node's exact ENOENT/ENOTDIR/ELOOP for this path.
      this.host.vfs.stat(path, true);
      throw systemError('ENOENT', 'open', path);
    }
    if (exists) {
      const st = this.host.vfs.stat(path, true);
      if (st.kind === 'dir') {
        if (f.writable) throw systemError('EISDIR', 'open', path);
      }
    }
    if (f.create && !exists) this.writeFileSync(path, new Uint8Array(0), { mode });
    else if (f.truncate) this.truncateSync(path, 0);

    let fd = FIRST_FD;
    while (this.files.has(fd)) fd++;
    if (this.files.size + FIRST_FD >= MAX_FDS) throw systemError('EMFILE', 'open', path);
    const content = f.append ? this.host.vfs.readFile(path) : new Uint8Array(0);
    this.files.set(fd, {
      path: this.abs(path),
      flags: flagString,
      position: f.append ? content.byteLength : 0,
      append: f.append,
      readable: f.readable,
      writable: f.writable,
      stat: null,
    });
    return fd;
  }

  private file(fd: number, syscall: string): OpenFile {
    const f = this.files.get(fd);
    if (!f) throw systemError('EBADF', syscall);
    return f;
  }

  closeSync(fd: number): void {
    if (fd <= 2) return; // stdio is not ours to close
    if (!this.files.delete(fd)) throw systemError('EBADF', 'close');
  }

  readSync(fd: number, buffer: Uint8Array, offset = 0, length = buffer.byteLength - offset, position: number | null = null): number {
    const f = this.file(fd, 'read');
    if (!f.readable) throw systemError('EBADF', 'read');
    const content = this.host.vfs.readFile(f.path);
    const start = position ?? f.position;
    if (start >= content.byteLength) return 0;
    const slice = content.subarray(start, Math.min(start + length, content.byteLength));
    buffer.set(slice, offset);
    if (position === null) f.position = start + slice.byteLength;
    return slice.byteLength;
  }

  writeSync(fd: number, buffer: Uint8Array, offset = 0, length = buffer.byteLength - offset, position: number | null = null): number {
    const f = this.file(fd, 'write');
    if (!f.writable) throw systemError('EBADF', 'write');
    const bytes = buffer.subarray(offset, offset + length);
    const existing = this.host.vfs.readFile(f.path);
    const at = f.append ? existing.byteLength : (position ?? f.position);
    const end = at + bytes.byteLength;
    const next = new Uint8Array(Math.max(existing.byteLength, end));
    next.set(existing, 0);
    next.set(bytes, at);
    this.writeFileSync(f.path, next);
    if (!f.append && position === null) f.position = end;
    return bytes.byteLength;
  }

  fstatSync(fd: number, bigint = false): Stats | BigIntStats {
    const f = this.file(fd, 'fstat');
    const st = this.host.vfs.stat(f.path, true);
    return bigint ? new BigIntStats(st) : new Stats(st);
  }

  ftruncateSync(fd: number, len = 0): void {
    const f = this.file(fd, 'ftruncate');
    this.truncateSync(f.path, len);
  }

  fsyncSync(fd: number): void {
    this.file(fd, 'fsync');
    // Writes reach the single-volume immediately; there is no OS cache to flush.
  }

  fdatasyncSync(fd: number): void {
    this.fsyncSync(fd);
  }

  fchmodSync(fd: number, mode: number): void {
    const f = this.file(fd, 'fchmod');
    this.chmodSync(f.path, mode);
  }

  futimesSync(fd: number, atime: number | Date, mtime: number | Date): void {
    const f = this.file(fd, 'futimes');
    this.utimesSync(f.path, atime, mtime);
  }

  /** Open descriptors (diagnostics). */
  get openFdCount(): number {
    return this.files.size;
  }
}

/** Maps numeric `open(2)` flags back to Node's string form (10 §4). */
function flagsToString(flags: number): string {
  const acc = flags & 3;
  const base = acc === 0 ? 'r' : acc === 1 ? 'w' : 'r+';
  if ((flags & fsConstants.O_EXCL) !== 0 && (flags & fsConstants.O_CREAT) !== 0) return base === 'w' ? 'wx' : 'wx+';
  if ((flags & fsConstants.O_APPEND) !== 0) {
    if ((flags & fsConstants.O_CREAT) !== 0) return base === 'r+' ? 'a+' : 'a';
  }
  if ((flags & fsConstants.O_TRUNC) !== 0 && base === 'r') return 'w';
  if ((flags & fsConstants.O_CREAT) !== 0 && !base.startsWith('w')) return `${base}+`;
  return base;
}

/** Builds a `Dirent` for a path, used by the recursive `readdir` form. */
function direntFor(vfs: WorkerVFS, fullPath: string, name: string): Dirent {
  try {
    return new Dirent(name, kindOfMode(vfs.stat(fullPath, false).mode), posix.dirname(fullPath));
  } catch {
    return new Dirent(name, 'file', posix.dirname(fullPath));
  }
}
