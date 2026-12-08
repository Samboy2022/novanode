/**
 * `MemoryVolume`: the canonical in-memory POSIX filesystem and the **only writer** (golden rule 1,
 * 07 §2). Lives on the main thread (kernel). Workers read through SharedVFS and write by sending
 * `VfsOp`s that the kernel applies here.
 *
 * S2.1: nodes, lookup, initial tree, read API.
 */
import { NODE_OVERHEAD_BYTES } from '../shared/constants';
import { systemError } from '../shared/errors';
import type { Logger } from '../shared/logger';
import { DEFAULT_CWD } from '../shared/path';
import {
  InodeAllocator,
  S_IFCHR,
  S_IFMT,
  createDir,
  createFile,
  isCharDevice,
  nodeSize,
  type DirNode,
  type Inode,
  type VFSNode,
} from './nodes';
import { walk, type Resolved } from './path-walk';

/** Result of `stat`/`lstat` (the fields of Node's `fs.Stats`; the fs polyfill wraps it). */
export interface StatResult {
  dev: number;
  ino: Inode;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  rdev: number;
  size: number;
  blksize: number;
  blocks: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
  kind: 'file' | 'dir' | 'symlink' | 'chardev';
}

/** Directory entry for `readdir(path, true)` (shape of Node's `Dirent` data). */
export interface Dirent {
  name: string;
  kind: 'file' | 'dir' | 'symlink' | 'chardev';
  parentPath: string;
}

/** Volume usage (07 §2.5, FR-11.4). */
export interface VolumeUsage {
  bytes: number;
  files: number;
  dirs: number;
  symlinks: number;
}

/** Constructor options (07 §2.1). */
export interface MemoryVolumeOptions {
  budgetBytes: number;
  clock?: () => number;
  logger: Logger;
}

/** Device number reported by `stat` (any stable value works; tools compare dev+ino). */
export const VOLUME_DEV = 2049;
/** Content of the `/usr/local/bin` shims; the shell recognises them by path (14 §5). */
export const SHIM_CONTENT = new TextEncoder().encode('#!/bin/sh\n# novanode built-in command shim\n');
const SHIMS = ['node', 'npm', 'npx', 'sh'];
const DEVICES = ['null', 'stdin', 'stdout', 'stderr', 'urandom'];

/** Kind as reported in stat/dirent. */
export function kindOf(node: VFSNode): StatResult['kind'] {
  if (node.kind === 'file') return isCharDevice(node) ? 'chardev' : 'file';
  return node.kind;
}

/** The canonical in-memory filesystem (07 §2.1). */
export class MemoryVolume {
  /** @internal Root directory. */
  protected readonly root: DirNode;
  /** @internal */
  protected readonly inodes = new InodeAllocator();
  /** @internal */
  protected readonly log: Logger;
  /** @internal */
  protected readonly now: () => number;
  /** @internal Last timestamp handed out by {@link tick} (monotonic clock, 07 §2.4). */
  protected lastTime = 0;
  /** @internal Σ content bytes + 64 B per node (07 §2.5). */
  protected bytesUsed = 0;
  /** @internal */
  protected counts = { files: 0, dirs: 0, symlinks: 0 };
  /** @internal */
  protected seqValue = 0;
  /** Budget in bytes; writes beyond it throw `ENOSPC` (FR-2.8). */
  readonly budgetBytes: number;

  constructor(opts: MemoryVolumeOptions) {
    if (!Number.isFinite(opts.budgetBytes) || opts.budgetBytes <= 0) throw new RangeError('budgetBytes must be a positive number');
    this.budgetBytes = opts.budgetBytes;
    this.now = opts.clock ?? Date.now;
    this.log = opts.logger.child('vfs');
    const t = this.tick();
    this.root = createDir(this.inodes.allocate(), 0o755, t);
    this.account(this.root, +1);
    this.buildInitialTree(t);
  }

  /** Increments on every successful op (07 §2.1). */
  get seq(): number {
    return this.seqValue;
  }

  /**
   * Monotonic per-volume clock: `max(now(), last + 1)`, so two changes in the same millisecond get
   * different mtimes (Vite/Tailwind change detection, 07 §2.4).
   * @internal
   */
  protected tick(): number {
    const t = Math.max(this.now(), this.lastTime + 1);
    this.lastTime = t;
    return t;
  }

  /** @internal Adds (`sign` +1) or removes (-1) one node from usage accounting. */
  protected account(node: VFSNode, sign: 1 | -1): void {
    this.bytesUsed += sign * (NODE_OVERHEAD_BYTES + (node.kind === 'file' ? node.content.byteLength : 0));
    if (node.kind === 'file') this.counts.files += sign;
    else if (node.kind === 'dir') this.counts.dirs += sign;
    else this.counts.symlinks += sign;
  }

  private buildInitialTree(t: number): void {
    const mk = (parent: DirNode, name: string, perm: number): DirNode => {
      const dir = createDir(this.inodes.allocate(), perm, t);
      parent.children.set(name, dir);
      parent.nlink++;
      this.account(dir, +1);
      return dir;
    };
    const file = (parent: DirNode, name: string, node: VFSNode) => {
      parent.children.set(name, node);
      this.account(node, +1);
    };
    mk(this.root, 'project', 0o755);
    mk(this.root, 'tmp', 0o1777);
    mk(mk(this.root, 'home', 0o755), 'user', 0o755);
    const bin = mk(mk(mk(this.root, 'usr', 0o755), 'local', 0o755), 'bin', 0o755);
    for (const name of SHIMS) file(bin, name, createFile(this.inodes.allocate(), 0o755, t, SHIM_CONTENT));
    const dev = mk(this.root, 'dev', 0o755);
    for (const name of DEVICES) file(dev, name, createFile(this.inodes.allocate(), 0o666, t, new Uint8Array(0), S_IFCHR));
    // `/proc/self/*` is generated on read by the fs polyfill; the kernel only keeps the marker dirs.
    mk(mk(this.root, 'proc', 0o555), 'self', 0o555);
  }

  /** @internal Looks up a path (absolute, or relative to `/project`). */
  protected resolve(path: string, follow: boolean, syscall: string, cwd = DEFAULT_CWD): Resolved {
    return walk(this.root, path, cwd, follow, { syscall, display: path });
  }

  /** @internal Looks up an existing node or throws `ENOENT`. */
  protected existing(path: string, follow: boolean, syscall: string, cwd = DEFAULT_CWD): Resolved & { node: VFSNode } {
    const r = this.resolve(path, follow, syscall, cwd);
    if (!r.node) throw systemError('ENOENT', syscall, path);
    if (r.trailingSlash && r.node.kind !== 'dir') throw systemError('ENOTDIR', syscall, path);
    return r as Resolved & { node: VFSNode };
  }

  /** Stat a path; `follow: false` is `lstat` (07 §2.2 rule 4). */
  stat(path: string, opts: { follow?: boolean } = {}): StatResult {
    const follow = opts.follow ?? true;
    return this.statNode(this.existing(path, follow, follow ? 'stat' : 'lstat').node);
  }

  /** @internal Stat data for a node (also used by `FdTable.fstat`). */
  statNode(node: VFSNode): StatResult {
    const size = nodeSize(node);
    return {
      dev: VOLUME_DEV,
      ino: node.inode,
      mode: node.mode,
      nlink: node.nlink,
      uid: node.uid,
      gid: node.gid,
      rdev: (node.mode & S_IFMT) === S_IFCHR ? 0x0103 : 0,
      size,
      blksize: 4096,
      blocks: Math.ceil(size / 512),
      atimeMs: node.atimeMs,
      mtimeMs: node.mtimeMs,
      ctimeMs: node.ctimeMs,
      birthtimeMs: node.birthtimeMs,
      kind: kindOf(node),
    };
  }

  /** File contents. Returns a view: callers must not mutate it (07 §2.1). */
  readFile(path: string): Uint8Array {
    const { node } = this.existing(path, true, 'open');
    if (node.kind === 'dir') throw systemError('EISDIR', 'read');
    if (node.kind !== 'file') throw systemError('EINVAL', 'read');
    return node.content;
  }

  /** Names (sorted by code unit) or `Dirent`s of a directory. */
  readdir(path: string, withTypes?: false): string[];
  readdir(path: string, withTypes: true): Dirent[];
  readdir(path: string, withTypes = false): string[] | Dirent[] {
    const r = this.existing(path, true, 'scandir');
    if (r.node.kind !== 'dir') throw systemError('ENOTDIR', 'scandir', path);
    const names = [...r.node.children.keys()].sort();
    if (!withTypes) return names;
    const dir = r.node;
    return names.map((name) => ({ name, kind: kindOf(dir.children.get(name)!), parentPath: r.path }));
  }

  /** Target of a symlink (as stored). Non-symlinks throw `EINVAL` (Linux). */
  readlink(path: string): string {
    const { node } = this.existing(path, false, 'readlink');
    if (node.kind !== 'symlink') throw systemError('EINVAL', 'readlink', path);
    return node.target;
  }

  /** Canonical absolute path with every symlink expanded. */
  realpath(path: string): string {
    return this.existing(path, true, 'realpath').path;
  }

  /** True if the path exists (following symlinks); never throws. */
  exists(path: string): boolean {
    try {
      const r = this.resolve(path, true, 'access');
      return r.node !== null && !(r.trailingSlash && r.node.kind !== 'dir');
    } catch {
      return false;
    }
  }

  /** Bytes and node counts (07 §2.5). */
  usage(): VolumeUsage {
    return { bytes: this.bytesUsed, ...this.counts };
  }
}
