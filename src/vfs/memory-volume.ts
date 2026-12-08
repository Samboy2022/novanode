/**
 * `MemoryVolume`: the canonical in-memory POSIX filesystem and the **only writer** (golden rule 1,
 * 07 §2). Lives on the main thread (kernel). Workers read through SharedVFS and write by sending
 * `VfsOp`s that the kernel applies here.
 *
 * - `apply` / `applyBatch` are the only mutation entry points. Both are atomic (undo journal).
 * - `seq` increases by one per successful op; listeners get `op` events after commit (S2.2 AC4).
 * - Usage is capped by `budgetBytes` (`ENOSPC` with the `ERR_MEMORY_BUDGET` hint, no partial write)
 *   and `memory-pressure` fires once when usage reaches 80 %, re-arming below 70 % (S2.4).
 */
import { DEFAULT_BUDGET_MB, MAX_BUDGET_MB, MEMORY_PRESSURE_RATIO } from '../shared/constants';
import { ERROR_CATALOGUE, systemError, type SystemError } from '../shared/errors';
import type { Logger } from '../shared/logger';
import type { VfsOp } from '../shared/vfs-types';
import { decodeSnapshot, encodeSnapshot, type EncodeOptions, type VFSBinarySnapshot } from './binary-snapshot';
import { S_IFCHR, S_IFMT, createDir, createFile, createSymlink, isCharDevice, nodeSize, type DirNode, type Inode, type VFSNode } from './nodes';
import { applyOp, type Change, type OpContext } from './operations';
import { VolumeCore } from './volume-core';

export type { Change, OpContext };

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
  kind: StatResult['kind'];
  parentPath: string;
}

/** Volume usage (07 §2.5, FR-11.4). */
export interface VolumeUsage {
  bytes: number;
  files: number;
  dirs: number;
  symlinks: number;
}

/** Result of one successful op (07 §2.1). */
export interface OpResult {
  /** Volume `seq` after this op. */
  seq: number;
  changes: Change[];
  /** `mkdir` recursive: first directory created. */
  created?: string;
  /** `rename`: physical source and destination. */
  renamed?: { from: string; to: string };
}

/** Payload of the `memory-pressure` event (NFR-3). */
export interface MemoryPressure {
  bytes: number;
  budgetBytes: number;
  ratio: number;
}

/** Unsubscribes a listener. */
export type Unsubscribe = () => void;

type OpListener = (op: VfsOp, result: OpResult, seq: number) => void;
type PressureListener = (p: MemoryPressure) => void;

/** Constructor options (07 §2.1). */
export interface MemoryVolumeOptions {
  budgetBytes: number;
  clock?: () => number;
  logger: Logger;
}

/** Context used when the SDK/kernel itself writes (pid 1, umask 022). */
export const KERNEL_CONTEXT: OpContext = { pid: 1, uid: 1000, umask: 0o022 };
/** Device number reported by `stat`. */
export const VOLUME_DEV = 2049;
/** Content of the `/usr/local/bin` shims; the shell recognises them by path (14 §5). */
export const SHIM_CONTENT = new TextEncoder().encode('#!/bin/sh\n# novanode built-in command shim\n');
/** Pressure re-arms when usage drops below this ratio (S2.4 AC2). */
export const PRESSURE_REARM_RATIO = 0.7;

const SHIMS = ['node', 'npm', 'npx', 'sh'];
const DEVICES = ['null', 'stdin', 'stdout', 'stderr', 'urandom'];

/**
 * Converts the `memoryBudgetMb` boot option to bytes: default 512 MiB, never above 2,048 MiB
 * (business rule 02 §7.9). Invalid values throw a `RangeError` naming the option.
 */
export function budgetBytesFromMb(mb: number = DEFAULT_BUDGET_MB): number {
  if (!Number.isFinite(mb) || mb <= 0) throw new RangeError(`memoryBudgetMb must be a positive number, got ${String(mb)}`);
  if (mb > MAX_BUDGET_MB) throw new RangeError(`memoryBudgetMb may not exceed ${MAX_BUDGET_MB} MiB (got ${mb})`);
  return Math.floor(mb * 1024 * 1024);
}

/** Kind as reported in stat/dirent. */
export function kindOf(node: VFSNode): StatResult['kind'] {
  if (node.kind === 'file') return isCharDevice(node) ? 'chardev' : 'file';
  return node.kind;
}

/** The canonical in-memory filesystem (07 §2.1). */
export class MemoryVolume {
  /** @internal State and journaled primitives (also used by `FdTable` and snapshots). */
  readonly core: VolumeCore;
  /** Budget in bytes; writes beyond it throw `ENOSPC` (FR-2.8). */
  readonly budgetBytes: number;
  private readonly log: Logger;
  private seqValue = 0;
  private pressured = false;
  private readonly opListeners = new Set<OpListener>();
  private readonly pressureListeners = new Set<PressureListener>();

  constructor(opts: MemoryVolumeOptions) {
    if (!Number.isFinite(opts.budgetBytes) || opts.budgetBytes <= 0) throw new RangeError('budgetBytes must be a positive number');
    if (opts.budgetBytes > MAX_BUDGET_MB * 1024 * 1024) throw new RangeError(`budgetBytes may not exceed ${MAX_BUDGET_MB} MiB (02 §7.9)`);
    this.budgetBytes = opts.budgetBytes;
    this.log = opts.logger.child('vfs');
    this.core = new VolumeCore(opts.clock ?? Date.now);
    this.buildInitialTree();
  }

  /** Increments on every successful op (07 §2.1). */
  get seq(): number {
    return this.seqValue;
  }

  private buildInitialTree(): void {
    const core = this.core;
    const t = core.tick();
    const mk = (parent: DirNode, name: string, perm: number): DirNode => {
      const dir = createDir(core.inodes.allocate(), perm, t);
      core.attachNew(parent, name, dir);
      return dir;
    };
    mk(core.root, 'project', 0o755);
    mk(core.root, 'tmp', 0o1777);
    mk(mk(core.root, 'home', 0o755), 'user', 0o755);
    const bin = mk(mk(mk(core.root, 'usr', 0o755), 'local', 0o755), 'bin', 0o755);
    for (const name of SHIMS) core.attachNew(bin, name, createFile(core.inodes.allocate(), 0o755, t, SHIM_CONTENT));
    const dev = mk(core.root, 'dev', 0o755);
    for (const name of DEVICES) core.attachNew(dev, name, createFile(core.inodes.allocate(), 0o666, t, new Uint8Array(0), S_IFCHR));
    // `/proc/self/*` is generated on read by the fs polyfill; the kernel only keeps the marker dirs.
    mk(mk(core.root, 'proc', 0o555), 'self', 0o555);
  }

  // ── Mutations ────────────────────────────────────────────────────────────────────────────

  /** The only single-op mutation entry point (07 §2.1). Atomic; throws Node-shaped errors. */
  apply(op: VfsOp, ctx: OpContext = KERNEL_CONTEXT): OpResult {
    return this.applyBatch([op], ctx)[0]!;
  }

  /** Applies ops atomically: all succeed, or the volume and `seq` are left unchanged (S2.2 AC2). */
  applyBatch(ops: VfsOp[], ctx: OpContext = KERNEL_CONTEXT): OpResult[] {
    const core = this.core;
    core.begin();
    const outcomes = [];
    try {
      for (let i = 0; i < ops.length; i++) {
        try {
          outcomes.push(applyOp(core, ops[i]!, ctx));
        } catch (e) {
          if (ops.length > 1 && e && typeof e === 'object') (e as { batchIndex?: number }).batchIndex = i;
          throw e;
        }
      }
      if (core.bytes > this.budgetBytes) throw this.budgetError(ops);
    } catch (e) {
      core.rollback();
      throw e;
    }
    core.commit();
    const results: OpResult[] = outcomes.map((o) => ({ ...o, seq: ++this.seqValue }));
    if (this.log.isEnabled('debug')) this.log.debug('ops', { count: ops.length, seq: this.seqValue }, ctx.pid);
    for (let i = 0; i < ops.length; i++) this.emitOp(ops[i]!, results[i]!);
    this.checkPressure();
    return results;
  }

  private budgetError(ops: VfsOp[]): SystemError & { hint: string } {
    const first = ops[0]!;
    const path = 'path' in first ? first.path : first.to;
    const err = systemError('ENOSPC', 'write', path) as SystemError & { hint: string };
    err.hint = ERROR_CATALOGUE.ERR_MEMORY_BUDGET.hint();
    this.log.warn('budget exceeded', { budgetBytes: this.budgetBytes, wouldUse: this.core.bytes, path });
    return err;
  }

  private emitOp(op: VfsOp, result: OpResult): void {
    for (const fn of this.opListeners) {
      try {
        fn(op, result, result.seq);
      } catch (e) {
        this.log.error('op listener threw', { error: String(e) });
      }
    }
  }

  private checkPressure(): void {
    const ratio = this.core.bytes / this.budgetBytes;
    if (!this.pressured && ratio >= MEMORY_PRESSURE_RATIO) {
      this.pressured = true;
      const payload: MemoryPressure = { bytes: this.core.bytes, budgetBytes: this.budgetBytes, ratio };
      this.log.warn('memory-pressure', payload);
      for (const fn of this.pressureListeners) {
        try {
          fn(payload);
        } catch (e) {
          this.log.error('memory-pressure listener threw', { error: String(e) });
        }
      }
    } else if (this.pressured && ratio < PRESSURE_REARM_RATIO) {
      this.pressured = false;
    }
  }

  /** Subscribes to committed ops (`op`) or memory pressure (`memory-pressure`). */
  on(event: 'op', fn: OpListener): Unsubscribe;
  on(event: 'memory-pressure', fn: PressureListener): Unsubscribe;
  on(event: 'op' | 'memory-pressure', fn: OpListener | PressureListener): Unsubscribe {
    const set = (event === 'op' ? this.opListeners : this.pressureListeners) as Set<typeof fn>;
    set.add(fn);
    return () => {
      set.delete(fn);
    };
  }

  // ── Snapshots (07 §5, S2.5) ──────────────────────────────────────────────────────────────

  /**
   * Encodes the volume (07 §5). Pass a filter `(path) => boolean`, or encode options such as
   * `{ exclude: ['node_modules', '.vite', 'dist'] }`.
   */
  toSnapshot(filter?: ((path: string) => boolean) | EncodeOptions): VFSBinarySnapshot {
    return encodeSnapshot(this, typeof filter === 'function' ? { filter } : (filter ?? {}));
  }

  /**
   * Restores a volume from a snapshot. File contents are views into the snapshot buffer; since
   * contents are never mutated in place, the first write simply replaces the view (copy-on-write).
   * `seq` continues from the snapshot's `volumeSeq`. Over-budget snapshots throw `ENOSPC`.
   */
  static fromSnapshot(snapshot: VFSBinarySnapshot, opts: MemoryVolumeOptions): MemoryVolume {
    const { manifest, data } = decodeSnapshot(snapshot);
    const vol = new MemoryVolume(opts);
    const core = vol.core;
    for (const e of manifest.entries) {
      if (e.p === '/') {
        core.root.mode = e.m;
        core.root.mtimeMs = e.t;
        continue;
      }
      const cut = e.p.lastIndexOf('/');
      const parent = core.existing(cut === 0 ? '/' : e.p.slice(0, cut), false, 'open').node;
      if (parent.kind !== 'dir') throw systemError('ENOTDIR', 'open', e.p);
      const name = e.p.slice(cut + 1);
      const existing = parent.children.get(name);
      if (existing?.kind === 'dir' && e.k === 'd') {
        existing.mode = e.m;
        existing.mtimeMs = e.t;
        continue;
      }
      if (existing) core.detach(parent, name);
      const ino = core.inodes.allocate();
      const node: VFSNode =
        e.k === 'f'
          ? createFile(ino, e.m, e.t, data.subarray(e.o!, e.o! + e.n!), e.m & S_IFMT)
          : e.k === 'd'
            ? createDir(ino, e.m, e.t)
            : createSymlink(ino, e.s!, e.t);
      node.mode = e.m;
      core.attachNew(parent, name, node);
    }
    vol.seqValue = manifest.volumeSeq;
    if (core.bytes > vol.budgetBytes) throw vol.budgetError([{ op: 'write', path: '/', data: new Uint8Array(0) }]);
    vol.log.info('restored snapshot', { entries: manifest.entries.length, bytes: core.bytes, lazyDirs: manifest.lazyDirNames.length });
    return vol;
  }

  // ── Reads ────────────────────────────────────────────────────────────────────────────────

  /** Stat a path; `follow: false` is `lstat` (07 §2.2 rule 4). */
  stat(path: string, opts: { follow?: boolean } = {}): StatResult {
    const follow = opts.follow ?? true;
    return this.statNode(this.core.existing(path, follow, follow ? 'stat' : 'lstat').node);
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
    const { node } = this.core.existing(path, true, 'open');
    if (node.kind === 'dir') throw systemError('EISDIR', 'read');
    if (node.kind !== 'file') throw systemError('EINVAL', 'read');
    return node.content;
  }

  /** Names (sorted by code unit) or `Dirent`s of a directory. */
  readdir(path: string, withTypes?: false): string[];
  readdir(path: string, withTypes: true): Dirent[];
  readdir(path: string, withTypes = false): string[] | Dirent[] {
    const r = this.core.existing(path, true, 'scandir');
    if (r.node.kind !== 'dir') throw systemError('ENOTDIR', 'scandir', path);
    const names = [...r.node.children.keys()].sort();
    if (!withTypes) return names;
    const dir = r.node;
    return names.map((name) => ({ name, kind: kindOf(dir.children.get(name)!), parentPath: r.path }));
  }

  /** Target of a symlink (as stored). Non-symlinks throw `EINVAL` (Linux). */
  readlink(path: string): string {
    const { node } = this.core.existing(path, false, 'readlink');
    if (node.kind !== 'symlink') throw systemError('EINVAL', 'readlink', path);
    return node.target;
  }

  /** Canonical absolute path with every symlink expanded. */
  realpath(path: string): string {
    return this.core.existing(path, true, 'realpath').path;
  }

  /** True if the path exists (following symlinks); never throws. */
  exists(path: string): boolean {
    try {
      const r = this.core.resolve(path, true, 'access');
      return r.node !== null && !(r.trailingSlash && r.node.kind !== 'dir');
    } catch {
      return false;
    }
  }

  /** Bytes and node counts (07 §2.5). */
  usage(): VolumeUsage {
    const c = this.core;
    return { bytes: c.bytes, files: c.files, dirs: c.dirs, symlinks: c.symlinks };
  }
}
