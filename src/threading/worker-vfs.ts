/**
 * `WorkerVFS` (worker): the read side of the filesystem as one process sees it (07 §1, §3.2, §3.4;
 * S3.2 AC3, S3.5). Lookup order:
 *
 *   1. **Overlay** of this process's own writes, kept until the kernel `seq` passed the write's seq.
 *   2. Full mode: **SharedVFSReader** (no messages). `LAZY` content → `resolve-lazy-sync` over
 *      SyncChannel (the kernel promotes it for everyone). Degraded: the local **SnapshotView**.
 *   3. **LazyFsClient** cache (async loads), for paths under lazy dirs.
 *
 * `ENOENT` is thrown only after all three missed. In degraded mode a synchronous read of a lazy file
 * that was never loaded throws `ERR_SYNC_UNAVAILABLE` naming the path (S3.5 AC3).
 */
import { systemError } from '../shared/errors';
import { posix } from '../shared/path';
import type { KernelToWorker, LazyStat } from '../shared/protocol';
import type { LazyFsClient } from './lazy-fs';
import { lazyError, type SharedVFSReader } from './shared-vfs-reader';
import type { SnapshotView, ViewEntry } from './snapshot-view';
import type { SyncChannelClient } from './sync-channel-client';

/** Unified stat shape returned by {@link WorkerVFS}. */
export interface WorkerStat {
  kind: 'file' | 'dir' | 'symlink' | 'chardev';
  mode: number;
  size: number;
  ino: number;
  mtimeMs: number;
}

/** Directory entry. */
export interface WorkerDirent {
  name: string;
  kind: WorkerStat['kind'];
}

type OverlayValue = { kind: 'file'; data: Uint8Array; mode: number; mtimeMs: number } | { kind: 'dir'; mode: number; mtimeMs: number } | { kind: 'deleted' };
interface OverlayEntry {
  value: OverlayValue;
  /** Kernel seq of the write, null until acknowledged. */
  seq: number | null;
}

/** Options for {@link WorkerVFS}. */
export interface WorkerVFSOptions {
  /** Full mode. */
  reader?: SharedVFSReader;
  sync?: SyncChannelClient;
  /** Degraded mode. */
  snapshot?: SnapshotView;
  lazy?: LazyFsClient;
  /** Lazy directory names for full mode (default `['node_modules']`). */
  lazyDirNames?: readonly string[];
  /** Base for relative paths (default `/project`). */
  cwd?: string;
  /** Posts `vfs-remap-ack` (full mode). */
  ackRemap?: (generation: number) => void;
}

const LETTER = { f: 'file', d: 'dir', l: 'symlink' } as const;

/** Per-process filesystem read view. */
export class WorkerVFS {
  private readonly opts: WorkerVFSOptions;
  private readonly overlay = new Map<string, OverlayEntry>();
  private readonly lazyNames: ReadonlySet<string>;
  private kernelSeq = 0;
  cwd: string;

  constructor(opts: WorkerVFSOptions) {
    if (!opts.reader && !opts.snapshot) throw new TypeError('WorkerVFS needs a SharedVFSReader (full) or a SnapshotView (degraded)');
    this.opts = opts;
    this.cwd = opts.cwd ?? '/project';
    this.lazyNames = new Set(opts.lazyDirNames ?? ['node_modules']);
    this.kernelSeq = opts.reader?.volumeSeq ?? opts.snapshot?.seq ?? 0;
  }

  /** Mode of this view. */
  get mode(): 'full' | 'degraded' {
    return this.opts.reader ? 'full' : 'degraded';
  }

  private abs(path: string): string {
    return posix.resolve(this.cwd, path);
  }

  private isLazyPath(path: string): boolean {
    if (this.opts.snapshot) return this.opts.snapshot.isLazyPath(path);
    for (const seg of path.split('/')) if (this.lazyNames.has(seg)) return true;
    return false;
  }

  // ── Overlay (own writes) ────────────────────────────────────────────────────────────────

  /** Records this process's write so it is visible before the kernel's mirror catches up. */
  recordWrite(path: string, data: Uint8Array, mode = 0o100644, seq: number | null = null): void {
    this.overlay.set(this.abs(path), { value: { kind: 'file', data, mode, mtimeMs: Date.now() }, seq });
  }

  /** Records a directory this process created. */
  recordMkdir(path: string, mode = 0o40755, seq: number | null = null): void {
    this.overlay.set(this.abs(path), { value: { kind: 'dir', mode, mtimeMs: Date.now() }, seq });
  }

  /** Records a deletion by this process. */
  recordRemove(path: string, seq: number | null = null): void {
    this.overlay.set(this.abs(path), { value: { kind: 'deleted' }, seq });
  }

  /** The kernel acknowledged the overlay write at `path` with `seq`. */
  ack(path: string, seq: number): void {
    const e = this.overlay.get(this.abs(path));
    if (e) e.seq = seq;
    this.prune();
  }

  /** Number of overlay entries (diagnostics, tests). */
  get overlaySize(): number {
    return this.overlay.size;
  }

  private currentSeq(): number {
    return Math.max(this.kernelSeq, this.opts.reader?.volumeSeq ?? 0);
  }

  private prune(): void {
    const seq = this.currentSeq();
    for (const [p, e] of this.overlay) if (e.seq !== null && e.seq <= seq) this.overlay.delete(p);
  }

  /** Handles `vfs-sync` / `vfs-remap` (07 §3.3–§3.4, §6). Returns true if consumed. */
  onKernelMessage(msg: KernelToWorker): boolean {
    if (msg.type === 'vfs-sync') {
      this.kernelSeq = Math.max(this.kernelSeq, msg.seq);
      this.opts.lazy?.invalidate(msg.paths);
      if (this.opts.snapshot && msg.files) this.opts.snapshot.apply(msg.seq, msg.files);
      this.prune();
      return true;
    }
    if (msg.type === 'vfs-remap' && this.opts.reader) {
      this.opts.reader.remap(msg.sab);
      this.opts.ackRemap?.(msg.generation);
      return true;
    }
    return false;
  }

  // ── Sync reads ─────────────────────────────────────────────────────────────────────────

  /** File bytes. */
  readFile(path: string): Uint8Array {
    const p = this.abs(path);
    const o = this.overlay.get(p)?.value;
    if (o) {
      if (o.kind === 'file') return o.data.slice();
      if (o.kind === 'dir') throw systemError('EISDIR', 'read');
      throw systemError('ENOENT', 'open', path);
    }
    const { reader, snapshot, lazy } = this.opts;
    if (reader) {
      const e = reader.lookup(p, { content: true, syscall: 'open' });
      if (e) {
        if (e.kind === 'dir') throw systemError('EISDIR', 'read');
        if (!e.lazy && e.data) return e.data;
        return this.resolveLazySync(e.path, path);
      }
      if (!reader.complete && this.opts.sync) return this.resolveLazySync(p, path);
      throw systemError('ENOENT', 'open', path);
    }
    const r = snapshot!.resolve(p, true, 'open');
    if (r.entry) {
      if (r.entry.kind === 'dir') throw systemError('EISDIR', 'read');
      if (!r.entry.lazy && r.entry.data) return r.entry.data.slice();
    }
    const cached = lazy?.cachedData(p) ?? lazy?.cachedData(r.path);
    if (cached) return cached.slice();
    if (r.entry?.lazy || this.isLazyPath(r.path)) throw lazyError(path);
    throw systemError('ENOENT', 'open', path);
  }

  private resolveLazySync(physical: string, display: string): Uint8Array {
    const sync = this.opts.sync;
    if (!sync) throw lazyError(display);
    const reply = sync.call({ kind: 'resolve-lazy-sync', path: physical });
    if (reply instanceof Uint8Array) return reply;
    const promotedPath = (reply as { path?: string }).path ?? physical;
    const e = this.opts.reader!.lookup(promotedPath, { content: true, syscall: 'open' });
    if (e?.data && !e.lazy) return e.data;
    throw lazyError(display);
  }

  /** `stat` (`follow`) / `lstat`. */
  stat(path: string, follow = true): WorkerStat {
    const p = this.abs(path);
    const syscall = follow ? 'stat' : 'lstat';
    const o = this.overlay.get(p)?.value;
    if (o) {
      if (o.kind === 'deleted') throw systemError('ENOENT', syscall, path);
      return { kind: o.kind, mode: o.mode, size: o.kind === 'file' ? o.data.byteLength : 4096, ino: 0, mtimeMs: o.mtimeMs };
    }
    const { reader, snapshot, lazy } = this.opts;
    if (reader) {
      const e = reader.lookup(p, { follow, syscall });
      if (e) return { kind: kindFromMode(e.kind, e.mode), mode: e.mode, size: e.kind === 'dir' ? 4096 : e.size, ino: e.inode, mtimeMs: e.mtimeMs };
      throw systemError('ENOENT', syscall, path);
    }
    const r = snapshot!.resolve(p, follow, syscall);
    if (r.entry) return viewStat(r.entry);
    const cached = lazy?.cachedStat(p, follow);
    if (cached) return lazyStat(cached);
    if (this.isLazyPath(r.path)) throw lazyError(path);
    throw systemError('ENOENT', syscall, path);
  }

  /** True if the path exists. Never throws (lazy unknowns report false). */
  exists(path: string): boolean {
    try {
      this.stat(path);
      return true;
    } catch {
      return false;
    }
  }

  /** Directory entries, sorted. */
  readdir(path: string): WorkerDirent[] {
    const p = this.abs(path);
    const o = this.overlay.get(p)?.value;
    if (o?.kind === 'deleted') throw systemError('ENOENT', 'scandir', path);
    if (o?.kind === 'file') throw systemError('ENOTDIR', 'scandir', path);
    const { reader, snapshot, lazy } = this.opts;
    let list: WorkerDirent[] | undefined;
    if (reader) {
      const e = reader.lookup(p, { content: true, syscall: 'scandir' });
      if (!e && !o) throw systemError('ENOENT', 'scandir', path);
      if (e && e.kind !== 'dir') throw systemError('ENOTDIR', 'scandir', path);
      list = (e?.listing ?? []).map(([name, t]) => ({ name, kind: LETTER[t] }));
    } else {
      const r = snapshot!.resolve(p, true, 'scandir');
      if (r.entry && r.entry.kind !== 'dir') throw systemError('ENOTDIR', 'scandir', path);
      const local = r.entry ? snapshot!.list(r.path) : undefined;
      if (local) list = local.map(([name, kind]) => ({ name, kind }));
      else {
        const cached = lazy?.cachedDir(p) ?? lazy?.cachedDir(r.path);
        if (cached) list = cached.map((d) => ({ name: d.name, kind: d.kind }));
        else if (r.entry?.lazy || this.isLazyPath(r.path)) throw lazyError(path);
        else if (!o) throw systemError('ENOENT', 'scandir', path);
        else list = [];
      }
    }
    return this.mergeOverlay(p, list);
  }

  private mergeOverlay(dir: string, list: WorkerDirent[]): WorkerDirent[] {
    const byName = new Map(list.map((d) => [d.name, d]));
    const prefix = dir === '/' ? '/' : `${dir}/`;
    for (const [p, e] of this.overlay) {
      if (!p.startsWith(prefix) || p.slice(prefix.length).includes('/')) continue;
      const name = p.slice(prefix.length);
      if (e.value.kind === 'deleted') byName.delete(name);
      else byName.set(name, { name, kind: e.value.kind });
    }
    return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /** Symlink target. */
  readlink(path: string): string {
    const p = this.abs(path);
    if (this.opts.reader) return this.opts.reader.readlink(p);
    const r = this.opts.snapshot!.resolve(p, false, 'readlink');
    if (!r.entry) throw systemError('ENOENT', 'readlink', path);
    if (r.entry.kind !== 'symlink') throw systemError('EINVAL', 'readlink', path);
    return r.entry.target ?? '';
  }

  /** Canonical physical path with all symlinks expanded (`ENOENT` if absent). */
  realpath(path: string): string {
    const p = this.abs(path);
    const o = this.overlay.get(p)?.value;
    if (o) {
      if (o.kind === 'deleted') throw systemError('ENOENT', 'realpath', path);
      return p;
    }
    if (this.opts.reader) {
      const e = this.opts.reader.lookup(p, { follow: true, syscall: 'realpath' });
      if (e) return e.path;
      throw systemError('ENOENT', 'realpath', path);
    }
    const r = this.opts.snapshot!.resolve(p, true, 'realpath');
    if (r.entry) return r.path;
    if (this.opts.lazy?.cachedStat(p, true)) return r.path;
    if (this.isLazyPath(r.path)) throw lazyError(path);
    throw systemError('ENOENT', 'realpath', path);
  }

  // ── Async reads (may load lazy content) ─────────────────────────────────────────────────

  /** File bytes; loads lazy files through the lazy FS (and caches them). */
  async readFileAsync(path: string): Promise<Uint8Array> {
    try {
      return this.readFile(path);
    } catch (e) {
      if ((e as { code?: string }).code !== 'ERR_SYNC_UNAVAILABLE' || !this.opts.lazy) throw e;
      return (await this.opts.lazy.read(this.abs(path))).slice();
    }
  }

  /** `stat`; loads lazy metadata through the lazy FS. */
  async statAsync(path: string, follow = true): Promise<WorkerStat> {
    try {
      return this.stat(path, follow);
    } catch (e) {
      if ((e as { code?: string }).code !== 'ERR_SYNC_UNAVAILABLE' || !this.opts.lazy) throw e;
      return lazyStat(await this.opts.lazy.stat(this.abs(path), follow));
    }
  }

  /** Directory entries; loads lazy listings through the lazy FS. */
  async readdirAsync(path: string): Promise<WorkerDirent[]> {
    try {
      return this.readdir(path);
    } catch (e) {
      if ((e as { code?: string }).code !== 'ERR_SYNC_UNAVAILABLE' || !this.opts.lazy) throw e;
      const p = this.abs(path);
      return this.mergeOverlay(p, (await this.opts.lazy.readdir(p)).map((d) => ({ name: d.name, kind: d.kind })));
    }
  }
}

function kindFromMode(kind: 'file' | 'dir' | 'symlink', mode: number): WorkerStat['kind'] {
  return kind === 'file' && (mode & 0o170000) === 0o020000 ? 'chardev' : kind;
}

function viewStat(e: ViewEntry): WorkerStat {
  return { kind: kindFromMode(e.kind, e.mode), mode: e.mode, size: e.size, ino: e.ino, mtimeMs: e.mtimeMs };
}

function lazyStat(s: LazyStat): WorkerStat {
  return { kind: s.kind, mode: s.mode, size: s.size, ino: s.ino, mtimeMs: s.mtimeMs };
}

