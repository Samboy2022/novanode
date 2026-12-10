/**
 * `VfsBridge` (kernel): connects `MemoryVolume` to the workers (05 §5.3, P3.T1.6, S3.5).
 *
 * - Full mode: every committed op is mirrored into SharedVFS **synchronously** (so a worker whose
 *   `vfs-write` returns already sees it), then changed paths are broadcast once per microtask as
 *   `vfs-sync { seq, paths }` so workers drop resolution/transform/lazy caches.
 * - Degraded mode: no SharedVFS; `vfs-sync` also carries `files` (bytes ≤ 1 MiB, metadata, deletes)
 *   so each worker's local snapshot stays fresh (07 §3.4). Lazy-dir files are never sent.
 * - Compaction: posts `vfs-remap` and forwards `vfs-remap-ack`s to the controller (S3.3).
 *
 * Also provides the kernel handlers for VFS sync calls (`vfs-write`, `vfs-op`, `resolve-lazy-sync`).
 */
import type { Logger } from '../shared/logger';
import type { KernelToWorker, SyncCall, VfsSyncFile } from '../shared/protocol';
import { systemError } from '../shared/errors';
import type { VfsOp } from '../shared/vfs-types';
import { KERNEL_CONTEXT, type MemoryVolume, type OpResult } from '../vfs/memory-volume';
import type { VFSNode } from '../vfs/nodes';
import type { SharedVFSController } from './shared-vfs';
import type { FdTable } from '../vfs/fd-table';
import type { SyncHandlers } from './sync-channel';

/** Largest file whose bytes ride along in a degraded `vfs-sync` (07 §3.4). */
export const VFS_SYNC_MAX_FILE_BYTES = 1024 * 1024;

/** Anything that can receive kernel messages (a `Worker`, a `MessagePort`, a test double). */
export interface WorkerTarget {
  postMessage(msg: KernelToWorker, transfer?: Transferable[]): void;
}

/** Options for {@link VfsBridge}. */
export interface VfsBridgeOptions {
  volume: MemoryVolume;
  logger: Logger;
  /** Present in full mode. */
  controller?: SharedVFSController;
  /** Lazy directory names (default `['node_modules']`). */
  lazyDirNames?: readonly string[];
}

const parentOf = (path: string) => {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? '/' : path.slice(0, cut);
};

/** Kernel side of VFS propagation to workers. */
export class VfsBridge {
  private readonly volume: MemoryVolume;
  private readonly controller: SharedVFSController | undefined;
  private readonly log: Logger;
  private readonly lazyDirs: ReadonlySet<string>;
  private readonly workers = new Map<number, WorkerTarget>();
  private readonly pending = new Map<string, boolean>(); // path → deep (rename)
  private scheduled = false;
  private readonly unsubscribe: () => void;

  constructor(opts: VfsBridgeOptions) {
    this.volume = opts.volume;
    this.controller = opts.controller;
    this.log = opts.logger.child('vfs-bridge');
    this.lazyDirs = new Set(opts.lazyDirNames ?? ['node_modules']);
    this.unsubscribe = this.volume.on('op', (op, result) => this.onOp(op, result));
    if (this.controller) this.controller.onRemap = (sab, generation) => this.broadcastRemap(sab, generation);
  }

  /** Registers a worker (by pid, or a pool worker id) for `vfs-sync` / `vfs-remap`. */
  addWorker(id: number, target: WorkerTarget): void {
    this.workers.set(id, target);
  }

  removeWorker(id: number): void {
    this.workers.delete(id);
  }

  /** A worker switched to the compacted buffer. */
  ackRemap(generation: number): void {
    this.controller?.ackRemap(generation);
  }

  private onOp(op: VfsOp, result: OpResult): void {
    this.controller?.mirror(op, result);
    for (const c of result.changes) {
      const deep = c.type === 'rename';
      this.pending.set(c.path, (this.pending.get(c.path) ?? false) || deep);
    }
    if (!this.scheduled && this.pending.size > 0) {
      this.scheduled = true;
      queueMicrotask(() => this.flush());
    }
  }

  /** Broadcasts pending changes now (normally runs once per microtask). */
  flush(): void {
    this.scheduled = false;
    if (this.pending.size === 0) return;
    const changed = [...this.pending];
    this.pending.clear();
    const paths = new Set<string>();
    for (const [p] of changed) {
      paths.add(p);
      if (p !== '/') paths.add(parentOf(p));
    }
    const msg: Extract<KernelToWorker, { type: 'vfs-sync' }> = { type: 'vfs-sync', seq: this.volume.seq, paths: [...paths] };
    if (!this.controller) msg.files = this.degradedFiles(changed, paths);
    for (const [id, w] of this.workers) {
      try {
        w.postMessage(msg);
      } catch (e) {
        this.log.warn('vfs-sync post failed', { id, error: String(e) });
      }
    }
  }

  private broadcastRemap(sab: SharedArrayBuffer, generation: number): number {
    let sent = 0;
    for (const [id, w] of this.workers) {
      try {
        w.postMessage({ type: 'vfs-remap', sab, generation });
        sent++;
      } catch (e) {
        this.log.warn('vfs-remap post failed', { id, error: String(e) });
      }
    }
    return sent;
  }

  private isLazy(path: string): boolean {
    for (const seg of path.split('/')) if (this.lazyDirs.has(seg)) return true;
    return false;
  }

  private lookup(path: string): VFSNode | null {
    try {
      return this.volume.core.resolve(path, false, 'lstat').node;
    } catch {
      return null;
    }
  }

  /** Degraded-mode file records for the changed paths (and their parents' metadata). */
  private degradedFiles(changed: Array<[string, boolean]>, paths: Set<string>): VfsSyncFile[] {
    const out = new Map<string, VfsSyncFile>();
    const add = (path: string, deep: boolean) => {
      if (out.has(path)) return;
      const node = this.lookup(path);
      if (node === null) {
        out.set(path, { path, data: null });
        return;
      }
      if (this.isLazy(path)) return; // lazy dirs are fetched on demand, never pushed
      const rec: VfsSyncFile = { path, data: new Uint8Array(0), mode: node.mode, mtimeMs: node.mtimeMs, inode: node.inode };
      if (node.kind === 'dir') {
        rec.kind = 'd';
      } else if (node.kind === 'symlink') {
        rec.kind = 'l';
        rec.target = node.target;
      } else {
        rec.kind = 'f';
        rec.size = node.content.byteLength;
        if (node.content.byteLength > VFS_SYNC_MAX_FILE_BYTES) rec.omitted = true;
        else rec.data = node.content.slice();
      }
      out.set(path, rec);
      if (deep && node.kind === 'dir') {
        for (const name of node.children.keys()) add(path === '/' ? `/${name}` : `${path}/${name}`, true);
      }
    };
    for (const [p, deep] of changed) add(p, deep);
    for (const p of paths) add(p, false);
    return [...out.values()];
  }

  /** Stops listening to the volume. */
  dispose(): void {
    this.unsubscribe();
    this.workers.clear();
  }
}

/** Options for {@link createVfsSyncHandlers}. */
export interface VfsSyncHandlerOptions {
  volume: MemoryVolume;
  controller?: SharedVFSController;
  /**
   * Returns the kernel `FdTable` of the calling process (10 §4). Descriptor identity belongs to the
   * kernel so an open file survives `unlink`/`rename` as on Linux; without it the `fd-*` calls
   * report `EBADF` rather than falling back to path-based behaviour, which would be wrong.
   */
  fdTableFor?: (pid: number) => FdTable | undefined;
}

/**
 * Kernel handlers for VFS sync calls (07 §4.2). `vfs-write` / `vfs-op` apply to the volume (the
 * bridge mirrors before the reply is written, so the caller reads its own write immediately).
 * `resolve-lazy-sync` promotes a lazy file into SharedVFS (S3.5 AC4) and answers
 * `{ promoted: true, path }`, or returns the bytes when it could not be promoted.
 */
export function createVfsSyncHandlers(opts: VfsSyncHandlerOptions): SyncHandlers {
  const { volume, controller, fdTableFor } = opts;
  const ctx = (pid: number) => ({ ...KERNEL_CONTEXT, pid });
  /** The caller's descriptor table, or `EBADF` when the process has none (never path fallback). */
  const table = (pid: number): FdTable => {
    const fds = fdTableFor?.(pid);
    if (!fds) throw systemError('EBADF', 'fd', undefined);
    return fds;
  };
  return {
    'vfs-write': (call, { pid }) => {
      const op: VfsOp = { op: 'write', path: call.path, data: call.data };
      if (call.flag !== undefined) op.flag = call.flag;
      if (call.mode !== undefined) op.mode = call.mode;
      return { seq: volume.apply(op, ctx(pid)).seq };
    },
    'vfs-op': (call, { pid }) => {
      const r = volume.apply(call.op, ctx(pid));
      const reply: { seq: number; created?: string; renamed?: { from: string; to: string } } = { seq: r.seq };
      if (r.created !== undefined) reply.created = r.created;
      if (r.renamed !== undefined) reply.renamed = r.renamed;
      return reply;
    },
    'fd-open': (call, { pid }) => {
      const fd = table(pid).open(call.path, call.flags as never, call.mode);
      return { fd };
    },
    'fd-close': (call, { pid }) => {
      table(pid).close(call.fd);
      return { ok: true };
    },
    /**
     * Whole-inode content, used only when the path no longer resolves (unlinked while open). The
     * common read path never gets here: it reads `SharedVFSReader` with no message at all (07 §3.2),
     * which is what keeps `createReadStream` on a 50 MiB file free of main-thread copying.
     */
    'fd-read-all': (call, { pid }) => table(pid).readAll(call.fd),
    'fd-write': (call, { pid }) => ({ written: table(pid).write(call.fd, call.data, call.position) }),
    'fd-path': (call, { pid }) => ({ path: table(pid).pathOf(call.fd) }),
    'fd-truncate': (call, { pid }) => {
      table(pid).truncate(call.fd, call.len);
      return { ok: true };
    },
    /**
     * `fstat`: stats the open **inode**, so it still answers after the path was renamed or unlinked.
     * The raw `StatResult` is returned and the worker builds `Stats`/`BigIntStats` from it, so the
     * field names and the `kind`→predicate mapping live in one place (`fs-stats.ts`).
     */
    'fd-fstat': (call, { pid }) => table(pid).fstat(call.fd),
    'resolve-lazy-sync': (call: Extract<SyncCall, { kind: 'resolve-lazy-sync' }>) => {
      const path = volume.realpath(call.path);
      if (controller?.promote(path)) return { promoted: true, path };
      return volume.readFile(path).slice();
    },
  };
}
