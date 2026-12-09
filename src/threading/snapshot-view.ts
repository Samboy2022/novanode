/**
 * `SnapshotView` (worker, degraded mode, 07 §3.4, S3.5): the worker's local copy of the project,
 * decoded from the transferred `.nnsnap` and kept fresh by degraded `vfs-sync` file records.
 * File contents stay views into the snapshot buffer until replaced. Directories excluded from the
 * snapshot (`lazyDirNames`, e.g. `/project/node_modules`) are known to exist but their contents are
 * fetched on demand through `LazyFsClient`.
 *
 * This is a read cache, not a filesystem: the kernel's `MemoryVolume` stays the only writer.
 */
import type { VfsSyncFile } from '../shared/protocol';
import { decodeSnapshot, type VFSBinarySnapshot } from '../vfs/binary-snapshot';
import { resolvePath, type WalkResult } from './path-resolve';

/** One entry of the local snapshot. */
export interface ViewEntry {
  kind: 'file' | 'dir' | 'symlink';
  mode: number;
  mtimeMs: number;
  ino: number;
  size: number;
  data?: Uint8Array;
  target?: string;
  /** Contents unknown locally (lazy dir, or file too large for `vfs-sync`). */
  lazy: boolean;
}

const parentOf = (path: string) => {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? '/' : path.slice(0, cut);
};
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const textEncoder = new TextEncoder();

/** Local, read-only project snapshot for degraded workers. */
export class SnapshotView {
  private readonly entries = new Map<string, ViewEntry>();
  private readonly children = new Map<string, Set<string>>();
  /** Absolute paths of lazy directories. */
  readonly lazyDirs: string[];
  /** Volume `seq` the view reflects. */
  seq: number;
  private nextIno = 1_000_000;

  constructor(snapshot: VFSBinarySnapshot) {
    const { manifest, data } = decodeSnapshot(snapshot);
    this.seq = manifest.volumeSeq;
    this.lazyDirs = [...manifest.lazyDirNames];
    for (const e of manifest.entries) {
      const entry: ViewEntry = {
        kind: e.k === 'f' ? 'file' : e.k === 'd' ? 'dir' : 'symlink',
        mode: e.m,
        mtimeMs: e.t,
        ino: this.nextIno++,
        size: e.k === 'f' ? e.n! : e.k === 'l' ? textEncoder.encode(e.s!).byteLength : 4096,
        lazy: false,
      };
      if (e.k === 'f') entry.data = data.subarray(e.o!, e.o! + e.n!);
      if (e.k === 'l') entry.target = e.s!;
      this.set(e.p, entry);
    }
    for (const dir of this.lazyDirs) {
      if (!this.entries.has(dir)) this.set(dir, { kind: 'dir', mode: 0o40755, mtimeMs: 0, ino: this.nextIno++, size: 4096, lazy: true });
    }
  }

  private set(path: string, entry: ViewEntry): void {
    this.entries.set(path, entry);
    if (path === '/') return;
    const parent = parentOf(path);
    let set = this.children.get(parent);
    if (!set) this.children.set(parent, (set = new Set()));
    set.add(nameOf(path));
  }

  private delete(path: string): void {
    for (const name of this.children.get(path) ?? []) this.delete(path === '/' ? `/${name}` : `${path}/${name}`);
    this.children.delete(path);
    this.entries.delete(path);
    this.children.get(parentOf(path))?.delete(nameOf(path));
  }

  /** True if `path` is inside (or is) a lazy directory. */
  isLazyPath(path: string): boolean {
    for (const dir of this.lazyDirs) if (path === dir || path.startsWith(`${dir}/`)) return true;
    return false;
  }

  /** Raw entry at a physical path. */
  get(path: string): ViewEntry | null {
    return this.entries.get(path) ?? null;
  }

  /** Resolves a path through symlinks (same rules as the kernel). */
  resolve(path: string, follow: boolean, syscall: string): WalkResult<ViewEntry> {
    return resolvePath(path, follow, (p) => this.get(p), syscall);
  }

  /** Sorted child names, or undefined for a lazy directory whose listing is unknown. */
  list(path: string): Array<[string, ViewEntry['kind']]> | undefined {
    const e = this.entries.get(path);
    if (!e || e.kind !== 'dir' || e.lazy) return undefined;
    return [...(this.children.get(path) ?? [])].sort().map((name) => [name, this.entries.get(path === '/' ? `/${name}` : `${path}/${name}`)!.kind]);
  }

  /** Applies a degraded `vfs-sync` (07 §3.4, S3.5 / P3.T5.5). */
  apply(seq: number, files: readonly VfsSyncFile[]): void {
    for (const f of files) {
      if (f.data === null) {
        this.delete(f.path);
        continue;
      }
      const prev = this.entries.get(f.path);
      const kind = f.kind === 'd' ? 'dir' : f.kind === 'l' ? 'symlink' : 'file';
      if (prev && prev.kind === 'dir' && kind !== 'dir') this.delete(f.path);
      const entry: ViewEntry = {
        kind,
        mode: f.mode ?? prev?.mode ?? 0,
        mtimeMs: f.mtimeMs ?? Date.now(),
        ino: f.inode ?? prev?.ino ?? this.nextIno++,
        size: kind === 'file' ? (f.size ?? f.data.byteLength) : kind === 'symlink' ? textEncoder.encode(f.target ?? '').byteLength : 4096,
        lazy: (kind === 'file' && f.omitted === true) || (kind === 'dir' && prev?.lazy === true),
      };
      if (kind === 'file' && !f.omitted) entry.data = f.data;
      if (kind === 'symlink') entry.target = f.target ?? '';
      this.set(f.path, entry);
    }
    this.seq = Math.max(this.seq, seq);
  }
}
