/**
 * `VfsImage`: kernel-side writer for **one** SharedVFS buffer (layout v2, 07 §3). It knows how to
 * put and remove entries, append to DATA, keep the hash index and the waste/tombstone counters,
 * and bracket a batch of writes with the seqlock. `SharedVFSController` decides *what* to write;
 * during compaction it drives two images at once (old + new buffer).
 *
 * Kernel only: never calls `Atomics.wait` (golden rule 2); it stores and notifies.
 */
import { ENTRY_INLINE_PATH_BYTES, MAX_ENTRIES, SHARED_VFS_INDEX_SLOTS, SHARED_VFS_LAYOUT_VERSION } from '../shared/constants';
import { fnv1a32 } from '../shared/hash';
import { utf8Encode } from '../shared/encoding';
import { DATA_OFFSET, E, F, H, createViews, entryBase, indexSlot, probe, type LayoutViews } from './shared-vfs-layout';

/** Metadata for one entry. */
export interface EntryMeta {
  /** `F.DIR` / `F.SYMLINK` / `F.EXEC` bits (ACTIVE, LONG_PATH, LAZY are set by the image). */
  typeFlags: number;
  mode: number;
  inode: number;
  mtimeMs: number;
  /** Real size (file bytes, symlink target length, listing length); kept even when LAZY. */
  size: number;
}

/** Outcome of {@link VfsImage.put}. */
export type PutResult = 'ok' | 'lazy' | 'no-data-space' | 'no-entry';

/** Writer over one SharedVFS buffer. */
export class VfsImage {
  readonly views: LayoutViews;
  /** path → entry index (kernel-side mirror of the index, for O(1) updates and compaction). */
  private readonly entries = new Map<string, number>();
  /** Tombstoned entry indices available for reuse. */
  private readonly free: number[] = [];
  private depth = 0;

  constructor(sab: SharedArrayBuffer, generation = 0) {
    this.views = createViews(sab);
    const i32 = this.views.i32;
    Atomics.store(i32, H.LAYOUT_VERSION, SHARED_VFS_LAYOUT_VERSION);
    Atomics.store(i32, H.GENERATION, generation);
  }

  get sab(): SharedArrayBuffer {
    return this.views.sab;
  }

  /** Header word. */
  header(word: number): number {
    return Atomics.load(this.views.i32, word);
  }

  /** Mirrored paths (kernel view). */
  paths(): IterableIterator<string> {
    return this.entries.keys();
  }

  has(path: string): boolean {
    return this.entries.has(path);
  }

  /** Entry index of a path, or -1. */
  indexOf(path: string): number {
    return this.entries.get(path) ?? -1;
  }

  /** Flags of a mirrored path (0 if absent). */
  flagsOf(path: string): number {
    const idx = this.entries.get(path);
    return idx === undefined ? 0 : this.views.u32[(entryBase(idx) + E.FLAGS) >> 2]!;
  }

  /** Bytes still free in DATA. */
  dataFree(): number {
    return this.views.dataCapacity - this.header(H.DATA_USED);
  }

  /** Live (non-wasted) bytes in DATA. */
  liveBytes(): number {
    return this.header(H.DATA_USED) - this.header(H.WASTE_BYTES);
  }

  /** Content bytes held by one path's entry in DATA (0 if lazy or absent). */
  contentBytes(path: string): number {
    const idx = this.entries.get(path);
    if (idx === undefined) return 0;
    const base = entryBase(idx);
    if (this.views.u32[(base + E.FLAGS) >> 2]! & F.LAZY) return 0;
    return this.views.u32[(base + E.CONTENT_LENGTH) >> 2]!;
  }

  /** Last-read stamp of a path's entry. */
  stampOf(path: string): number {
    const idx = this.entries.get(path);
    return idx === undefined ? 0 : Atomics.load(this.views.stamps, idx);
  }

  /** Starts a write batch: takes the writer lock and makes `SEQ` odd. Re-entrant. */
  begin(): void {
    if (this.depth++ > 0) return;
    const i32 = this.views.i32;
    if (Atomics.compareExchange(i32, H.WRITER_LOCK, 0, 1) !== 0) throw new Error('SharedVFS writer lock already held');
    Atomics.add(i32, H.SEQ, 1);
  }

  /** Ends a write batch: publishes `VOLUME_SEQ`, makes `SEQ` even, releases the lock, wakes spinners. */
  end(volumeSeq: number): void {
    if (--this.depth > 0) return;
    const i32 = this.views.i32;
    Atomics.store(i32, H.VOLUME_SEQ, volumeSeq);
    Atomics.add(i32, H.READ_CLOCK, 1);
    Atomics.add(i32, H.SEQ, 1);
    Atomics.store(i32, H.WRITER_LOCK, 0);
    Atomics.notify(i32, H.SEQ);
  }

  /** True while inside {@link begin}/{@link end}. */
  get writing(): boolean {
    return this.depth > 0;
  }

  /**
   * Writes (or overwrites) the entry for `path`. `content` null → metadata only (`LAZY`).
   * Returns `'lazy'` for that case, `'no-data-space'` if the bytes did not fit (stored `LAZY`),
   * `'no-entry'` if the entry table is full (path not mirrored, `OVERFLOW` set).
   * Must be called between {@link begin} and {@link end}.
   */
  put(path: string, meta: EntryMeta, content: Uint8Array | null): PutResult {
    const v = this.views;
    const pathBytes = utf8Encode(path);
    let idx = this.entries.get(path);
    let base: number;
    let longPath = false;
    if (idx === undefined) {
      const fresh = this.allocEntry();
      if (fresh < 0) {
        Atomics.store(v.i32, H.OVERFLOW, 1);
        return 'no-entry';
      }
      idx = fresh;
      base = entryBase(idx);
      v.u32[(base + E.FLAGS) >> 2] = 0;
      if (pathBytes.length > ENTRY_INLINE_PATH_BYTES) {
        const off = this.allocData(pathBytes.length);
        if (off < 0) {
          this.free.push(idx);
          Atomics.add(v.i32, H.TOMBSTONES, 1);
          return 'no-data-space';
        }
        v.u8.set(pathBytes, DATA_OFFSET + off);
        v.u32[(base + E.PATH) >> 2] = off;
        v.u32[(base + E.PATH + 4) >> 2] = pathBytes.length;
        longPath = true;
      } else {
        v.u8.set(pathBytes, base + E.PATH);
      }
      const hash = fnv1a32(pathBytes);
      v.u32[(base + E.PATH_HASH) >> 2] = hash;
      v.u16[(base + E.PATH_LENGTH) >> 1] = pathBytes.length;
      this.insertIndex(hash, idx);
      this.entries.set(path, idx);
      Atomics.store(v.stamps, idx, 0);
    } else {
      base = entryBase(idx);
      const old = v.u32[(base + E.FLAGS) >> 2]!;
      longPath = (old & F.LONG_PATH) !== 0;
      if (!(old & F.LAZY)) this.addWaste(v.u32[(base + E.CONTENT_LENGTH) >> 2]!);
      v.u32[(base + E.FLAGS) >> 2] = old & ~F.ACTIVE;
    }

    let result: PutResult = content === null ? 'lazy' : 'ok';
    let offset = 0;
    if (content !== null && content.byteLength > 0) {
      offset = this.allocData(content.byteLength);
      if (offset < 0) {
        offset = 0;
        result = 'no-data-space';
      } else {
        v.u8.set(content, DATA_OFFSET + offset);
      }
    }
    const lazy = result !== 'ok';
    v.u32[(base + E.CONTENT_OFFSET) >> 2] = offset;
    v.u32[(base + E.CONTENT_LENGTH) >> 2] = lazy ? meta.size : (content?.byteLength ?? 0);
    v.u32[(base + E.MODE) >> 2] = meta.mode;
    v.u32[(base + E.INODE) >> 2] = meta.inode;
    v.f64[(base + E.MTIME) >> 3] = meta.mtimeMs;
    const flags = meta.typeFlags | (longPath ? F.LONG_PATH : 0) | (lazy ? F.LAZY : 0);
    v.u32[(base + E.FLAGS) >> 2] = flags | F.ACTIVE; // ACTIVE last (07 §3.1)
    return result;
  }

  /** Removes a path's entry (tombstone). No-op if absent. Must be inside begin/end. */
  remove(path: string): void {
    const idx = this.entries.get(path);
    if (idx === undefined) return;
    const v = this.views;
    const base = entryBase(idx);
    const flags = v.u32[(base + E.FLAGS) >> 2]!;
    if (!(flags & F.LAZY)) this.addWaste(v.u32[(base + E.CONTENT_LENGTH) >> 2]!);
    if (flags & F.LONG_PATH) this.addWaste(v.u32[(base + E.PATH + 4) >> 2]!);
    v.u32[(base + E.FLAGS) >> 2] = 0;
    const hash = v.u32[(base + E.PATH_HASH) >> 2]!;
    for (let i = 0; i < SHARED_VFS_INDEX_SLOTS; i++) {
      const slot = indexSlot(hash, i);
      const value = v.i32[slot]!;
      if (value === 0) break;
      if (value === idx + 1) {
        v.i32[slot] = -1;
        break;
      }
    }
    this.entries.delete(path);
    this.free.push(idx);
    Atomics.add(v.i32, H.TOMBSTONES, 1);
  }

  /** Marks a path's content as not mirrored (keeps metadata). Must be inside begin/end. */
  markLazy(path: string): void {
    const idx = this.entries.get(path);
    if (idx === undefined) return;
    const v = this.views;
    const at = (entryBase(idx) + E.FLAGS) >> 2;
    const flags = v.u32[at]!;
    if (flags & (F.LAZY | F.DIR | F.SYMLINK)) return;
    this.addWaste(v.u32[(entryBase(idx) + E.CONTENT_LENGTH) >> 2]!);
    v.u32[at] = flags | F.LAZY;
  }

  /** Marks the buffer as no longer mirrored (replaced after compaction). */
  retire(): void {
    Atomics.store(this.views.i32, H.RETIRED, 1);
  }

  private allocEntry(): number {
    const i32 = this.views.i32;
    const reused = this.free.pop();
    if (reused !== undefined) {
      Atomics.sub(i32, H.TOMBSTONES, 1);
      return reused;
    }
    const count = Atomics.load(i32, H.ENTRY_COUNT);
    if (count >= MAX_ENTRIES) return -1;
    Atomics.store(i32, H.ENTRY_COUNT, count + 1);
    return count;
  }

  private allocData(n: number): number {
    const i32 = this.views.i32;
    const used = Atomics.load(i32, H.DATA_USED);
    const aligned = (used + 7) & ~7;
    if (aligned + n > this.views.dataCapacity) return -1;
    this.addWaste(aligned - used);
    Atomics.store(i32, H.DATA_USED, aligned + n);
    return aligned;
  }

  private addWaste(n: number): void {
    if (n > 0) Atomics.add(this.views.i32, H.WASTE_BYTES, n);
  }

  private insertIndex(hash: number, idx: number): void {
    const i32 = this.views.i32;
    for (let i = 0; i < SHARED_VFS_INDEX_SLOTS; i++) {
      const slot = indexSlot(hash, i);
      const value = i32[slot]!;
      if (value === 0 || value === -1) {
        i32[slot] = idx + 1;
        return;
      }
    }
    throw new Error('SharedVFS index full'); // impossible: 131,072 slots for 65,536 entries
  }

  /** Test helper: entry index for a path via the shared index (what readers see). */
  probe(path: string): number {
    const bytes = utf8Encode(path);
    return probe(this.views, fnv1a32(bytes), bytes);
  }
}

/**
 * Least-recently-read eviction plan (07 §3.3, S3.3 AC4). When live data plus `pendingBytes` would
 * exceed `highRatio` of DATA, picks `candidates` with content (oldest `STAMPS` first) until the
 * total drops to `targetRatio`.
 */
export function planLruEviction(img: VfsImage, candidates: Iterable<string>, pendingBytes: number, highRatio: number, targetRatio: number): Set<string> {
  const evict = new Set<string>();
  const capacity = img.views.dataCapacity;
  let need = img.liveBytes() + pendingBytes;
  if (need <= capacity * highRatio) return evict;
  const ordered = [...candidates].filter((p) => img.contentBytes(p) > 0).sort((a, b) => img.stampOf(a) - img.stampOf(b));
  for (const p of ordered) {
    if (need <= capacity * targetRatio) break;
    need -= img.contentBytes(p);
    evict.add(p);
  }
  return evict;
}
