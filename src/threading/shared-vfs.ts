/**
 * `SharedVFSController` (kernel): mirrors `MemoryVolume` into SharedVFS layout v2 so workers can
 * read synchronously without messaging (07 §3, S3.1), promotes lazy files (S3.5 AC4) and compacts
 * the buffer without blocking readers (S3.3).
 *
 * - **Hot set** (05 §10): files under a lazy directory (`node_modules`) are mirrored as metadata
 *   only (`LAZY`) until some process reads them (`promote`). Everything else is mirrored in full.
 * - **Mirror** is planned against kernel-side bookkeeping (kinds, children, inode → paths) and then
 *   applied to every live buffer inside one seqlock window per buffer.
 * - **Compaction** builds a fresh buffer in ≤ 8 ms slices from the volume (the truth), replays
 *   paths changed meanwhile, swaps, and keeps mirroring into the old buffer until every worker
 *   acknowledged `vfs-remap` (or 2 s passed).
 *
 * Kernel only: never blocks (golden rule 2).
 */
import { COMPACT_TOMBSTONE_RATIO, COMPACT_WASTE_BYTES, DEFAULT_SHARED_VFS_MB, KERNEL_SLICE_MS } from '../shared/constants';
import { utf8Encode } from '../shared/encoding';
import type { Logger } from '../shared/logger';
import type { VfsOp } from '../shared/vfs-types';
import type { MemoryVolume, OpResult } from '../vfs/memory-volume';
import type { VFSNode } from '../vfs/nodes';
import { VfsImage, type EntryMeta } from './shared-vfs-image';
import { F, H, sharedVfsBytes } from './shared-vfs-layout';

/** Compaction never runs for fewer tombstones than this (avoids thrashing tiny volumes). */
export const MIN_COMPACT_TOMBSTONES = 256;
/** How long the old buffer stays mirrored after `vfs-remap` if not every worker acknowledged. */
export const REMAP_RELEASE_MS = 2000;
/** Eviction runs when live data would exceed this share of DATA, and evicts down to the target. */
export const EVICT_HIGH_RATIO = 0.9;
export const EVICT_TARGET_RATIO = 0.75;
/** Compaction slices stop after this long, leaving headroom under the 8 ms kernel budget. */
export const COMPACT_SLICE_TARGET_MS = KERNEL_SLICE_MS / 2;
/** Paths still dirty at the end of compaction that may be replayed inside the swap task. */
export const MAX_SWAP_REPLAY = 256;

/** Options for {@link SharedVFSController}. */
export interface SharedVFSControllerOptions {
  volume: MemoryVolume;
  logger: Logger;
  /** Buffer size, 64–256 MiB (default 128). */
  sizeMb?: number;
  /** Directory names whose files start `LAZY` (default `['node_modules']`). */
  lazyDirNames?: readonly string[];
  /**
   * Called after compaction swapped buffers; must post `vfs-remap` to every worker and return how
   * many acknowledgements to expect (`ackRemap`).
   */
  onRemap?: (sab: SharedArrayBuffer, generation: number) => number;
  /** Automatic compaction when triggers fire (default true). */
  autoCompact?: boolean;
}

type Kind = 'f' | 'd' | 'l';
type Action = { path: string; node: VFSNode | null };
type Prepared = { path: string; meta: EntryMeta | null; content: Uint8Array | null };

const childPath = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
const parentOf = (path: string) => {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? '/' : path.slice(0, cut);
};
const kindLetter = (node: VFSNode): Kind => (node.kind === 'dir' ? 'd' : node.kind === 'symlink' ? 'l' : 'f');

/** Lets the event loop run between compaction slices. */
function yieldToEventLoop(): Promise<void> {
  const s = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (s?.yield) return s.yield();
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Kernel-side SharedVFS writer (07 §3.1). */
export class SharedVFSController {
  private readonly volume: MemoryVolume;
  private readonly log: Logger;
  private readonly lazyDirs: ReadonlySet<string>;
  /** Remap hook (see {@link SharedVFSControllerOptions.onRemap}); `VfsBridge` sets it. */
  onRemap: SharedVFSControllerOptions['onRemap'];
  private readonly autoCompact: boolean;
  private image: VfsImage;
  /** Old buffers still mirrored until their workers acknowledged the remap. */
  private readonly retiring = new Map<number, { image: VfsImage; pending: number; timer: ReturnType<typeof setTimeout> }>();
  // Logical bookkeeping (independent of any buffer).
  private readonly kinds = new Map<string, Kind>();
  private readonly children = new Map<string, Set<string>>();
  private readonly inodePaths = new Map<number, Set<string>>();
  private readonly pathInode = new Map<string, number>();
  /** Lazy-eligible files whose content is mirrored (read by some process). */
  private readonly promoted = new Set<string>();
  /** Paths stored `LAZY` only because DATA was full. */
  private readonly starved = new Set<string>();
  private dirty: Set<string> | null = null;
  private compaction: Promise<void> | null = null;
  private compactTimer: ReturnType<typeof setTimeout> | null = null;
  private starvedWasteMark = -1;
  /** Stats of the most recent compaction (diagnostics, S3.3 AC3). */
  lastCompaction: { generation: number; slices: number; overBudget: number; longestSliceMs: number; swapMs: number; evicted: number; totalMs: number } | null = null;

  constructor(opts: SharedVFSControllerOptions) {
    this.volume = opts.volume;
    this.log = opts.logger.child('shared-vfs');
    this.lazyDirs = new Set(opts.lazyDirNames ?? ['node_modules']);
    this.onRemap = opts.onRemap;
    this.autoCompact = opts.autoCompact ?? true;
    this.image = new VfsImage(new SharedArrayBuffer(sharedVfsBytes(opts.sizeMb ?? DEFAULT_SHARED_VFS_MB)));
    this.mirrorAll();
  }

  /** The current buffer (sent to new workers in `init`). */
  get sab(): SharedArrayBuffer {
    return this.image.sab;
  }

  /** Current compaction generation. */
  get generation(): number {
    return this.image.header(H.GENERATION);
  }

  /** @internal The current image (tests, diagnostics). */
  get current(): VfsImage {
    return this.image;
  }

  /** True while a compaction is running. */
  get compacting(): boolean {
    return this.compaction !== null;
  }

  /** Header counters for diagnostics. */
  stats(): { entries: number; dataUsed: number; waste: number; tombstones: number; generation: number; volumeSeq: number } {
    const img = this.image;
    return {
      entries: img.header(H.ENTRY_COUNT),
      dataUsed: img.header(H.DATA_USED),
      waste: img.header(H.WASTE_BYTES),
      tombstones: img.header(H.TOMBSTONES),
      generation: img.header(H.GENERATION),
      volumeSeq: img.header(H.VOLUME_SEQ),
    };
  }

  /** True if `path` is under a lazy directory (`node_modules`). */
  isLazyPath(path: string): boolean {
    let start = 1;
    while (start < path.length) {
      let end = path.indexOf('/', start);
      if (end < 0) end = path.length;
      if (this.lazyDirs.has(path.slice(start, end))) return true;
      start = end + 1;
    }
    return false;
  }

  // ── Mirroring ─────────────────────────────────────────────────────────────────────────

  /** Mirrors the whole volume (boot, after restore). */
  mirrorAll(): void {
    const actions: Action[] = [];
    this.planTree('/', this.lookup('/'), actions);
    this.applyActions(actions);
  }

  /**
   * Mirrors one committed op (07 §3.1). Uses the op's reported changes: `rename`-type changes are
   * synced deeply (a moved directory brings its subtree), and each changed path's parent listing
   * is rewritten. Returns the paths whose entries changed.
   */
  mirror(_op: VfsOp, result: OpResult): string[] {
    const actions: Action[] = [];
    const seen = new Set<string>();
    const parents = new Set<string>();
    for (const change of result.changes) {
      const node = this.lookup(change.path);
      if (change.type === 'rename' || node === null) this.planTree(change.path, node, actions, seen);
      else this.planNode(change.path, node, actions, seen);
      if (change.path !== '/') parents.add(parentOf(change.path));
    }
    for (const dir of parents) {
      if (seen.has(dir)) continue;
      const node = this.lookup(dir);
      if (node?.kind === 'dir') this.planNode(dir, node, actions, seen);
    }
    this.applyActions(actions);
    return actions.map((a) => a.path);
  }

  /**
   * Mirrors a lazy file's content so every process can read it synchronously (S3.5 AC4).
   * `path` must be physical. Returns false if it is not a file or the bytes did not fit.
   */
  promote(path: string): boolean {
    const node = this.lookup(path);
    if (!node || node.kind !== 'file') return false;
    if (this.isLazyPath(path)) this.promoted.add(path);
    if (this.image.has(path) && !(this.image.flagsOf(path) & F.LAZY)) return true;
    this.applyActions([{ path, node }]);
    const ok = this.image.has(path) && !(this.image.flagsOf(path) & F.LAZY);
    if (ok) this.log.debug('promoted', { path, bytes: node.content.byteLength });
    return ok;
  }

  private lookup(path: string): VFSNode | null {
    try {
      return this.volume.core.resolve(path, false, 'lstat').node;
    } catch {
      return null;
    }
  }

  /** Plans `path` and, for directories, its whole subtree; removes stale mirrored descendants. */
  private planTree(path: string, node: VFSNode | null, actions: Action[], seen = new Set<string>()): void {
    if (node === null) {
      this.planRemove(path, actions, seen);
      return;
    }
    if (this.kinds.get(path) === 'd' && node.kind !== 'dir') this.planRemoveChildren(path, actions, seen);
    this.planNode(path, node, actions, seen);
    if (node.kind !== 'dir') return;
    const mirrored = this.children.get(path);
    if (mirrored) {
      for (const name of [...mirrored]) if (!node.children.has(name)) this.planRemove(childPath(path, name), actions, seen);
    }
    for (const [name, child] of node.children) this.planTree(childPath(path, name), child, actions, seen);
  }

  private planNode(path: string, node: VFSNode, actions: Action[], seen: Set<string>): void {
    if (seen.has(path)) return;
    seen.add(path);
    actions.push({ path, node });
    if (!this.kinds.has(path) && path !== '/') this.childSet(parentOf(path)).add(path.slice(path.lastIndexOf('/') + 1));
    this.kinds.set(path, kindLetter(node));
    if (node.kind === 'file') {
      const prev = this.pathInode.get(path);
      if (prev !== node.inode) {
        if (prev !== undefined) this.inodePaths.get(prev)?.delete(path);
        this.pathInode.set(path, node.inode);
        let set = this.inodePaths.get(node.inode);
        if (!set) this.inodePaths.set(node.inode, (set = new Set()));
        set.add(path);
      }
      // Hard links: other names of the same inode show the same bytes.
      if (node.nlink > 1) {
        for (const other of this.inodePaths.get(node.inode) ?? []) {
          if (other !== path && !seen.has(other) && this.lookup(other) === node) this.planNode(other, node, actions, seen);
        }
      }
    } else {
      this.forgetInode(path);
    }
  }

  private planRemove(path: string, actions: Action[], seen: Set<string>): void {
    if (!this.kinds.has(path)) return;
    this.planRemoveChildren(path, actions, seen);
    seen.add(path);
    actions.push({ path, node: null });
    this.kinds.delete(path);
    this.children.get(parentOf(path))?.delete(path.slice(path.lastIndexOf('/') + 1));
    this.forgetInode(path);
    this.promoted.delete(path);
    this.starved.delete(path);
  }

  private planRemoveChildren(path: string, actions: Action[], seen: Set<string>): void {
    const names = this.children.get(path);
    if (!names) return;
    for (const name of [...names]) this.planRemove(childPath(path, name), actions, seen);
    this.children.delete(path);
  }

  private childSet(dir: string): Set<string> {
    let set = this.children.get(dir);
    if (!set) this.children.set(dir, (set = new Set()));
    return set;
  }

  private forgetInode(path: string): void {
    const ino = this.pathInode.get(path);
    if (ino === undefined) return;
    this.pathInode.delete(path);
    const set = this.inodePaths.get(ino);
    set?.delete(path);
    if (set?.size === 0) this.inodePaths.delete(ino);
  }

  /**
   * Applies planned actions to the current buffer and every retiring buffer. Listings and
   * encodings are prepared **before** the seqlock is taken, so `SEQ` stays odd only for the copies.
   */
  private applyActions(actions: Action[]): void {
    if (actions.length === 0) return;
    const seq = this.volume.seq;
    const prepared = actions.map((a) => this.prepare(a.path, a.node, false));
    for (const img of this.targets()) {
      img.begin();
      try {
        for (const p of prepared) this.put(img, p);
      } finally {
        img.end(seq);
      }
    }
    if (this.dirty) for (const a of actions) this.dirty.add(a.path);
    this.maybeCompact();
  }

  private *targets(): Generator<VfsImage> {
    yield this.image;
    for (const r of this.retiring.values()) yield r.image;
  }

  /** Writes one path into one buffer. `evict` forces file content to `LAZY`. */
  private write(img: VfsImage, path: string, node: VFSNode | null, evict: boolean): void {
    this.put(img, this.prepare(path, node, evict));
  }

  /** Computes what to store for a path (outside the seqlock window). */
  private prepare(path: string, node: VFSNode | null, evict: boolean): Prepared {
    if (node === null) return { path, meta: null, content: null };
    const meta: EntryMeta = { typeFlags: 0, mode: node.mode, inode: node.inode, mtimeMs: node.mtimeMs, size: 0 };
    let content: Uint8Array | null;
    if (node.kind === 'dir') {
      meta.typeFlags = F.DIR;
      content = this.listing(node);
    } else if (node.kind === 'symlink') {
      meta.typeFlags = F.SYMLINK;
      content = utf8Encode(node.target);
    } else {
      meta.typeFlags = node.mode & 0o111 ? F.EXEC : 0;
      const lazy = evict || (this.isLazyPath(path) && !this.promoted.has(path));
      content = lazy ? null : node.content;
    }
    meta.size = content?.byteLength ?? (node.kind === 'file' ? node.content.byteLength : 0);
    return { path, meta, content };
  }

  private put(img: VfsImage, prepared: Prepared): void {
    const { path, meta, content } = prepared;
    if (meta === null) {
      img.remove(path);
      return;
    }
    const r = img.put(path, meta, content);
    if (r === 'no-data-space' && img === this.image) {
      this.starved.add(path);
      this.log.warn('SharedVFS data region full; stored metadata only', { path, bytes: meta.size });
    } else if (r === 'no-entry' && img === this.image) {
      this.log.warn('SharedVFS entry table full; path not mirrored', { path });
    } else if (r === 'ok' && img === this.image) {
      this.starved.delete(path);
    }
  }

  /** Directory listing: `name\ttype\n`, sorted by code unit (07 §3). */
  private listing(dir: VFSNode & { kind: 'dir' }): Uint8Array {
    let text = '';
    for (const name of [...dir.children.keys()].sort()) text += `${name}\t${kindLetter(dir.children.get(name)!)}\n`;
    return utf8Encode(text);
  }

  // ── Compaction (S3.3) ─────────────────────────────────────────────────────────────────

  /** True if a compaction trigger fired (FR-3.3). */
  needsCompaction(): boolean {
    const img = this.image;
    const waste = img.header(H.WASTE_BYTES);
    const tomb = img.header(H.TOMBSTONES);
    if (waste > COMPACT_WASTE_BYTES) return true;
    if (tomb >= MIN_COMPACT_TOMBSTONES && tomb > img.header(H.ENTRY_COUNT) * COMPACT_TOMBSTONE_RATIO) return true;
    // DATA full: compact if there is waste to reclaim or lazy content to evict since the last try.
    return this.starved.size > 0 && waste > this.starvedWasteMark;
  }

  private maybeCompact(): void {
    if (!this.autoCompact || this.compaction || this.compactTimer || !this.needsCompaction()) return;
    this.compactTimer = setTimeout(() => {
      this.compactTimer = null;
      void this.compact();
    }, 0);
  }

  /** Compacts into a second buffer in ≤ 8 ms slices, then swaps (07 §3.3). Concurrent calls share one run. */
  compact(): Promise<void> {
    if (!this.compaction) {
      this.compaction = this.runCompaction().finally(() => {
        this.compaction = null;
        this.maybeCompact();
      });
    }
    return this.compaction;
  }

  private async runCompaction(): Promise<void> {
    const old = this.image;
    const started = performance.now();
    const generation = old.header(H.GENERATION) + 1;
    const next = new VfsImage(new SharedArrayBuffer(old.sab.byteLength), generation);
    const evict = this.planEviction(old);
    this.dirty = new Set();
    let slices = 0;
    let longest = 0;
    let overBudget = 0;
    // Copy every path from the volume in slices; then replay paths changed meanwhile, also in
    // slices, until few enough are left to finish in the swap task.
    let batch: Array<[string, boolean]> = [...this.kinds.keys()].map((p) => [p, evict.has(p)]);
    const entries = batch.length;
    while (batch.length > 0) {
      let i = 0;
      while (i < batch.length) {
        const t0 = performance.now();
        next.begin();
        try {
          do {
            const [path, ev] = batch[i++]!;
            this.write(next, path, this.kinds.has(path) ? this.lookup(path) : null, ev);
          } while (i < batch.length && performance.now() - t0 < COMPACT_SLICE_TARGET_MS);
        } finally {
          next.end(this.volume.seq);
        }
        const took = performance.now() - t0;
        longest = Math.max(longest, took);
        if (took > KERNEL_SLICE_MS) overBudget++;
        slices++;
        await yieldToEventLoop();
      }
      if (this.dirty.size <= MAX_SWAP_REPLAY) break;
      batch = [...this.dirty].map((p) => [p, false]);
      this.dirty.clear();
    }
    const dirty = this.dirty;
    this.dirty = null;
    const tSwap = performance.now();
    next.begin();
    try {
      for (const path of dirty) this.write(next, path, this.kinds.has(path) ? this.lookup(path) : null, false);
    } finally {
      next.end(this.volume.seq);
    }
    this.starved.clear();
    for (const p of next.paths()) if ((next.flagsOf(p) & F.LAZY) && !this.isLazyPath(p)) this.starved.add(p);
    this.starvedWasteMark = this.starved.size > 0 ? next.header(H.WASTE_BYTES) : -1;
    this.image = next;
    const expected = this.onRemap?.(next.sab, generation) ?? 0;
    this.retire(old, generation, expected);
    const swapMs = performance.now() - tSwap;
    longest = Math.max(longest, swapMs);
    if (swapMs > KERNEL_SLICE_MS) overBudget++;
    if (overBudget > 0) this.log.warn('compaction task over the 8 ms budget', { generation, overBudget, longestMs: longest });
    this.lastCompaction = { generation, slices, overBudget, longestSliceMs: longest, swapMs, evicted: evict.size, totalMs: performance.now() - started };
    this.log.info('compacted', {
      generation,
      entries,
      evicted: evict.size,
      dataUsed: next.header(H.DATA_USED),
      reclaimed: old.header(H.DATA_USED) - next.header(H.DATA_USED),
      slices,
      longestSliceMs: Math.round(longest * 100) / 100,
      totalMs: Math.round(performance.now() - started),
    });
  }

  /** LRU eviction plan: least-recently-read promoted lazy-dir files, when live data won't fit (S3.3 AC4). */
  private planEviction(img: VfsImage): Set<string> {
    const evict = new Set<string>();
    const capacity = img.views.dataCapacity;
    let need = img.liveBytes();
    for (const p of this.starved) need += this.lookupSize(p);
    if (need <= capacity * EVICT_HIGH_RATIO) return evict;
    const candidates = [...this.promoted].filter((p) => img.contentBytes(p) > 0).sort((a, b) => img.stampOf(a) - img.stampOf(b));
    for (const p of candidates) {
      if (need <= capacity * EVICT_TARGET_RATIO) break;
      need -= img.contentBytes(p);
      evict.add(p);
      this.promoted.delete(p);
    }
    if (evict.size > 0) this.log.info('evicting lazy contents', { files: evict.size });
    return evict;
  }

  private lookupSize(path: string): number {
    const node = this.lookup(path);
    return node?.kind === 'file' ? node.content.byteLength : 0;
  }

  private retire(image: VfsImage, generation: number, expected: number): void {
    if (expected <= 0) {
      image.retire();
      return;
    }
    const timer = setTimeout(() => this.release(generation), REMAP_RELEASE_MS);
    this.retiring.set(generation, { image, pending: expected, timer });
  }

  /** A worker switched to the buffer of `generation` (`vfs-remap-ack`). */
  ackRemap(generation: number): void {
    const r = this.retiring.get(generation);
    if (r && --r.pending <= 0) this.release(generation);
  }

  private release(generation: number): void {
    const r = this.retiring.get(generation);
    if (!r) return;
    clearTimeout(r.timer);
    this.retiring.delete(generation);
    r.image.retire();
    if (r.pending > 0) this.log.warn('released old SharedVFS before every worker acknowledged', { generation, pending: r.pending });
  }

  /** Stops timers (runtime dispose). */
  dispose(): void {
    if (this.compactTimer) clearTimeout(this.compactTimer);
    for (const g of [...this.retiring.keys()]) this.release(g);
  }
}
