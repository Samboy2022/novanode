/**
 * `fs.Stats`, `fs.BigIntStats`, `fs.Dirent` and `fs.Dirent`-adjacent helpers (10 §4, S6.2).
 *
 * These are classes because packages use them as such: `instanceof fs.Stats`, `stats.isFile()`,
 * `Object.assign({}, stats)`. The field *order* also matters — `Object.keys(stats)` is asserted by
 * some test frameworks and by Node's own tests, and this order matches Node 22.
 */
import type { WorkerDirent, WorkerStat } from '../../threading/worker-vfs';

/** `fs.Stats` for a `WorkerStat`. */
export class Stats {
  dev: number;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  rdev: number;
  blksize: number;
  ino: number;
  size: number;
  blocks: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
  atime: Date;
  mtime: Date;
  ctime: Date;
  birthtime: Date;

  constructor(stat: { mode: number; size: number; ino: number; mtimeMs: number; nlink?: number; atimeMs?: number; ctimeMs?: number; birthtimeMs?: number }) {
    this.dev = 0;
    this.mode = stat.mode;
    this.nlink = stat.nlink ?? 1;
    this.uid = 1000;
    this.gid = 1000;
    this.rdev = 0;
    this.blksize = 4096;
    this.ino = stat.ino;
    this.size = stat.size;
    this.blocks = Math.ceil(stat.size / 512);
    this.atimeMs = stat.atimeMs ?? stat.mtimeMs;
    this.mtimeMs = stat.mtimeMs;
    this.ctimeMs = stat.ctimeMs ?? stat.mtimeMs;
    this.birthtimeMs = stat.birthtimeMs ?? stat.mtimeMs;
    this.atime = new Date(this.atimeMs);
    this.mtime = new Date(this.mtimeMs);
    this.ctime = new Date(this.ctimeMs);
    this.birthtime = new Date(this.birthtimeMs);
  }

  isFile(): boolean {
    return (this.mode & 0o170000) === 0o100000;
  }

  isDirectory(): boolean {
    return (this.mode & 0o170000) === 0o040000;
  }

  isBlockDevice(): boolean {
    return (this.mode & 0o170000) === 0o060000;
  }

  isCharacterDevice(): boolean {
    return (this.mode & 0o170000) === 0o020000;
  }

  isSymbolicLink(): boolean {
    return (this.mode & 0o170000) === 0o120000;
  }

  isFIFO(): boolean {
    return (this.mode & 0o170000) === 0o010000;
  }

  isSocket(): boolean {
    return (this.mode & 0o170000) === 0o140000;
  }
}

/** `fs.BigIntStats`: the same fields as `bigint`. */
export class BigIntStats {
  dev = 0n;
  mode: bigint;
  nlink: bigint;
  uid = 1000n;
  gid = 1000n;
  rdev = 0n;
  blksize = 4096n;
  ino: bigint;
  size: bigint;
  blocks: bigint;
  atimeMs: bigint;
  mtimeMs: bigint;
  ctimeMs: bigint;
  birthtimeMs: bigint;
  atimeNs: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
  atime: Date;
  mtime: Date;
  ctime: Date;
  birthtime: Date;

  constructor(stat: { mode: number; size: number; ino: number; mtimeMs: number; nlink?: number }) {
    this.mode = BigInt(stat.mode);
    this.nlink = BigInt(stat.nlink ?? 1);
    this.ino = BigInt(stat.ino);
    this.size = BigInt(stat.size);
    this.blocks = BigInt(Math.ceil(stat.size / 512));
    const ms = BigInt(Math.trunc(stat.mtimeMs));
    this.atimeMs = ms;
    this.mtimeMs = ms;
    this.ctimeMs = ms;
    this.birthtimeMs = ms;
    this.atimeNs = ms * 1_000_000n;
    this.mtimeNs = ms * 1_000_000n;
    this.ctimeNs = ms * 1_000_000n;
    this.birthtimeNs = ms * 1_000_000n;
    this.atime = new Date(stat.mtimeMs);
    this.mtime = new Date(stat.mtimeMs);
    this.ctime = new Date(stat.mtimeMs);
    this.birthtime = new Date(stat.mtimeMs);
  }

  isFile(): boolean {
    return this.mode % 0o100000n === this.mode - this.mode % 0o100000n && (this.mode & 0o170000n) === 0o100000n;
  }

  isDirectory(): boolean {
    return (this.mode & 0o170000n) === 0o040000n;
  }

  isBlockDevice(): boolean {
    return (this.mode & 0o170000n) === 0o060000n;
  }

  isCharacterDevice(): boolean {
    return (this.mode & 0o170000n) === 0o020000n;
  }

  isSymbolicLink(): boolean {
    return (this.mode & 0o170000n) === 0o120000n;
  }

  isFIFO(): boolean {
    return (this.mode & 0o170000n) === 0o010000n;
  }

  isSocket(): boolean {
    return (this.mode & 0o170000n) === 0o140000n;
  }
}

/** `fs.Dirent`: one directory entry, with Node 22's `parentPath` (and the deprecated `path`). */
export class Dirent {
  readonly name: string;
  readonly parentPath: string;
  readonly path: string;
  private readonly kind: WorkerStat['kind'];

  constructor(name: string, kind: WorkerStat['kind'], parentPath = '') {
    this.name = name;
    this.kind = kind;
    this.parentPath = parentPath;
    this.path = parentPath;
  }

  isFile(): boolean {
    return this.kind === 'file';
  }

  isDirectory(): boolean {
    return this.kind === 'dir';
  }

  isSymbolicLink(): boolean {
    return this.kind === 'symlink';
  }

  isBlockDevice(): boolean {
    return false;
  }

  isCharacterDevice(): boolean {
    return this.kind === 'chardev';
  }

  isFIFO(): boolean {
    return false;
  }

  isSocket(): boolean {
    return false;
  }
}

/**
 * Mode bits for a kind, matching what the kernel puts in `MemoryVolume` nodes.
 *
 * `WorkerStat.mode` already carries the type bits, so this is only used where a kind is known but a
 * mode is not (e.g. synthesising the `/proc` entries).
 */
export function modeForKind(kind: WorkerStat['kind'], perms = 0o644): number {
  switch (kind) {
    case 'dir':
      return 0o040000 | 0o755;
    case 'symlink':
      return 0o120000 | 0o777;
    case 'chardev':
      return 0o020000 | 0o666;
    default:
      return 0o100000 | perms;
  }
}

/** The file type of a `Stats`/`BigIntStats`, for `fs.readdir({ withFileTypes: true })`. */
export function kindOfMode(mode: number): WorkerStat['kind'] {
  switch (mode & 0o170000) {
    case 0o040000:
      return 'dir';
    case 0o120000:
      return 'symlink';
    case 0o020000:
      return 'chardev';
    default:
      return 'file';
  }
}

/** Converts a virtual-FS entry to a `Dirent`. */
export function direntFrom(entry: WorkerDirent, parentPath: string): Dirent {
  return new Dirent(entry.name, entry.kind, parentPath);
}
