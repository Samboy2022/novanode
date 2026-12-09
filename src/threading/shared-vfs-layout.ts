/**
 * SharedVFS **layout v2** (07 §3, ADR 0001): offsets, header words, entry flags, typed views and the
 * hash-index probe. Shared by the kernel writer (`SharedVFSController`, `VfsImage`) and the worker
 * reader (`SharedVFSReader`). Nothing here blocks or writes; it is pure layout arithmetic.
 *
 * ```text
 * HEADER   0           64 B        16 × Int32 (H.*)
 * INDEX    64          524,288 B   131,072 × Int32 slots: 0 empty · -1 tombstone · entryIndex+1
 * ENTRIES  524,352     17,825,792  65,536 × 272-byte entries
 * DATA     18,350,144  …           append-only bytes: file contents, dir listings, long paths
 * STAMPS   size-256 KiB 262,144 B  65,536 × Int32 last-read stamps (LRU, S3.3 AC4)
 * ```
 */
import {
  ENTRY_BYTES,
  ENTRY_INLINE_PATH_BYTES,
  MAX_ENTRIES,
  MAX_SHARED_VFS_MB,
  MIN_SHARED_VFS_MB,
  SHARED_VFS_HEADER_BYTES,
  SHARED_VFS_INDEX_SLOTS,
} from '../shared/constants';

/** Header word indices (Int32). */
export const H = {
  /** Seqlock counter: odd while the writer is active. */
  SEQ: 0,
  /** Entries ever allocated (high-water mark). */
  ENTRY_COUNT: 1,
  /** Next free byte in DATA (relative to DATA). */
  DATA_USED: 2,
  /** 0 free / 1 held (kernel re-entrancy guard). */
  WRITER_LOCK: 3,
  /** Bytes orphaned by overwrite/delete. */
  WASTE_BYTES: 4,
  /** Deleted entries. */
  TOMBSTONES: 5,
  /** Always 2. */
  LAYOUT_VERSION: 6,
  /** Increments on each compaction. */
  GENERATION: 7,
  /** MemoryVolume `seq` this mirror reflects. */
  VOLUME_SEQ: 8,
  /** Logical clock readers copy into STAMPS on content reads (LRU eviction). */
  READ_CLOCK: 9,
  /** 1 once the kernel stopped mirroring into this buffer (replaced by compaction). */
  RETIRED: 10,
  /** 1 if some path could not be mirrored (entry table full): misses must ask the kernel. */
  OVERFLOW: 11,
} as const;

/** Entry flag bits (07 §3). */
export const F = {
  ACTIVE: 1,
  DIR: 2,
  SYMLINK: 4,
  LONG_PATH: 8,
  /** Content not mirrored: metadata only, bytes come from the kernel (lazy FS). */
  LAZY: 16,
  EXEC: 32,
} as const;

/** Entry field byte offsets (within one 272-byte entry). */
export const E = {
  FLAGS: 0,
  CONTENT_OFFSET: 4,
  CONTENT_LENGTH: 8,
  MODE: 12,
  PATH_HASH: 16,
  INODE: 20,
  MTIME: 24,
  PATH_LENGTH: 32,
  PATH: 36,
} as const;

export const INDEX_OFFSET = SHARED_VFS_HEADER_BYTES;
export const ENTRIES_OFFSET = INDEX_OFFSET + SHARED_VFS_INDEX_SLOTS * 4;
export const DATA_OFFSET = ENTRIES_OFFSET + MAX_ENTRIES * ENTRY_BYTES;
export const STAMPS_BYTES = MAX_ENTRIES * 4;
const INDEX_MASK = SHARED_VFS_INDEX_SLOTS - 1;
const INDEX_I32 = INDEX_OFFSET >> 2;
const MiB = 1024 * 1024;

/** Typed views over one SharedVFS buffer. All regions are 8-byte aligned. */
export interface LayoutViews {
  readonly sab: SharedArrayBuffer;
  readonly i32: Int32Array;
  readonly u32: Uint32Array;
  readonly u16: Uint16Array;
  readonly f64: Float64Array;
  readonly u8: Uint8Array;
  /** Last-read stamps, one per entry. */
  readonly stamps: Int32Array;
  /** Usable bytes in DATA. */
  readonly dataCapacity: number;
}

/** Buffer size in bytes for a size in MiB (64–256, 07 §3). */
export function sharedVfsBytes(sizeMb: number): number {
  if (!Number.isInteger(sizeMb) || sizeMb < MIN_SHARED_VFS_MB || sizeMb > MAX_SHARED_VFS_MB) {
    throw new RangeError(`sharedVfsMb must be an integer from ${MIN_SHARED_VFS_MB} to ${MAX_SHARED_VFS_MB}, got ${String(sizeMb)}`);
  }
  return sizeMb * MiB;
}

/** Creates the views for a buffer. Throws if the buffer is too small for the fixed regions. */
export function createViews(sab: SharedArrayBuffer): LayoutViews {
  const dataCapacity = sab.byteLength - DATA_OFFSET - STAMPS_BYTES;
  if (dataCapacity <= 0) throw new RangeError(`SharedVFS buffer too small: ${sab.byteLength} bytes`);
  return {
    sab,
    i32: new Int32Array(sab),
    u32: new Uint32Array(sab),
    u16: new Uint16Array(sab),
    f64: new Float64Array(sab),
    u8: new Uint8Array(sab),
    stamps: new Int32Array(sab, sab.byteLength - STAMPS_BYTES, MAX_ENTRIES),
    dataCapacity,
  };
}

/** Byte offset of entry `idx`. */
export function entryBase(idx: number): number {
  return ENTRIES_OFFSET + idx * ENTRY_BYTES;
}

/** Index slot (Int32 position) for probe step `i` of `hash`. */
export function indexSlot(hash: number, i: number): number {
  return INDEX_I32 + ((hash + i) & INDEX_MASK);
}

/** True if entry `idx` stores exactly `path` (hash already matched). */
export function entryPathEquals(v: LayoutViews, idx: number, path: Uint8Array): boolean {
  const base = entryBase(idx);
  const len = v.u16[(base + E.PATH_LENGTH) >> 1]!;
  if (len !== path.length) return false;
  let at = base + E.PATH;
  if (v.u32[(base + E.FLAGS) >> 2]! & F.LONG_PATH) {
    at = DATA_OFFSET + v.u32[(base + E.PATH) >> 2]!;
    if (at + len > DATA_OFFSET + v.dataCapacity) return false; // torn read; the seqlock retries
  }
  const u8 = v.u8;
  for (let i = 0; i < len; i++) if (u8[at + i] !== path[i]) return false;
  return true;
}

/**
 * Finds the entry for `path` (UTF-8 bytes, hash `hash`): linear probing over the index, skipping
 * tombstones, stopping at an empty slot. Returns the entry index or -1.
 */
export function probe(v: LayoutViews, hash: number, path: Uint8Array): number {
  const i32 = v.i32;
  const u32 = v.u32;
  for (let i = 0; i < SHARED_VFS_INDEX_SLOTS; i++) {
    const slotValue = i32[indexSlot(hash, i)]!;
    if (slotValue === 0) return -1;
    if (slotValue < 0) continue;
    const idx = slotValue - 1;
    if (idx >= MAX_ENTRIES) return -1; // torn
    if (u32[(entryBase(idx) + E.PATH_HASH) >> 2] === hash && entryPathEquals(v, idx, path)) return idx;
  }
  return -1;
}

export { ENTRY_INLINE_PATH_BYTES };
