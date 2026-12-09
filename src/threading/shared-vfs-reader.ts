/**
 * `SharedVFSReader` (worker): synchronous `stat` / `readFile` / `readdir` / `readlink` / `exists`
 * straight from SharedVFS, with **no message** to the kernel (07 §3.2, S3.2, FR-3.1).
 *
 * Consistency is a seqlock: read `SEQ` (odd → writer active → wait ≤ 1 ms and retry), do the whole
 * lookup and copy, re-read `SEQ`; equal → the copy is consistent (FR-3.2). Up to 64 attempts.
 * Content is always copied out (`slice`), so results never alias shared memory.
 *
 * Worker only (it uses `Atomics.wait`); exempt from the kernel lint rule in `eslint.config.js`.
 */
import { MAX_ENTRIES } from '../shared/constants';
import { utf8Decode, utf8Encode } from '../shared/encoding';
import { novaError, type NovaError, systemError } from '../shared/errors';
import { fnv1a32 } from '../shared/hash';
import type { Logger } from '../shared/logger';
import { resolvePath, type WalkEntry } from './path-resolve';
import { DATA_OFFSET, E, F, H, createViews, entryBase, probe, type LayoutViews } from './shared-vfs-layout';

/** Attempts before giving up on a consistent read (07 §3.2). */
export const READ_ATTEMPTS = 64;
/** Longest total wait for an active writer before giving up (a writer never holds SEQ odd this long). */
export const MAX_SPIN_MS = 1000;

/** One entry as copied out of SharedVFS. */
export interface SharedEntry extends WalkEntry {
  /** Physical path. */
  path: string;
  mode: number;
  inode: number;
  mtimeMs: number;
  /** Bytes (file), target length (symlink) or listing length (dir). */
  size: number;
  /** Content not mirrored yet (lazy `node_modules` file or no room): ask the kernel. */
  lazy: boolean;
  /** Copied file bytes (when requested and not lazy). */
  data?: Uint8Array;
  /** Directory listing `[name, type]` (when requested). */
  listing?: Array<[string, 'f' | 'd' | 'l']>;
}

/** Directory entry from {@link SharedVFSReader.readdir} with types. */
export interface SharedDirent {
  name: string;
  kind: 'file' | 'dir' | 'symlink';
}

/** Options for {@link SharedVFSReader.lookup}. */
export interface LookupOptions {
  /** Follow a final symlink (default true). */
  follow?: boolean;
  /** Copy file bytes / parse dir listings (default false). */
  content?: boolean;
  /** Syscall name for errors (default `stat`). */
  syscall?: string;
}

const LETTER_KIND = { f: 'file', d: 'dir', l: 'symlink' } as const;

/** Lock-free reader over one SharedVFS buffer. */
export class SharedVFSReader {
  private v: LayoutViews;
  private readonly log: Logger | undefined;
  /** Reads that needed more than one attempt (diagnostics, torture test). */
  retries = 0;

  constructor(sab: SharedArrayBuffer, logger?: Logger) {
    this.v = createViews(sab);
    this.log = logger?.child('shared-vfs-reader');
  }

  /** Switches to a compacted buffer (`vfs-remap`, S3.3). */
  remap(sab: SharedArrayBuffer): void {
    this.v = createViews(sab);
  }

  /** The buffer in use. */
  get sab(): SharedArrayBuffer {
    return this.v.sab;
  }

  /** Compaction generation of the buffer in use. */
  get generation(): number {
    return Atomics.load(this.v.i32, H.GENERATION);
  }

  /** MemoryVolume `seq` the buffer reflects. */
  get volumeSeq(): number {
    return Atomics.load(this.v.i32, H.VOLUME_SEQ);
  }

  /** True if every path is mirrored (no entry-table overflow): a miss is a real miss. */
  get complete(): boolean {
    return Atomics.load(this.v.i32, H.OVERFLOW) === 0;
  }

  /** True once the kernel stopped updating this buffer (a newer one exists). */
  get retired(): boolean {
    return Atomics.load(this.v.i32, H.RETIRED) === 1;
  }

  /**
   * Runs `fn` until it saw a stable `SEQ` before and after (07 §3.2). Up to 64 attempts that saw
   * a concurrent change; waits while the writer is active are bounded by time ({@link MAX_SPIN_MS}).
   */
  consistent<T>(fn: (v: LayoutViews) => T): T {
    const i32 = this.v.i32;
    let attempts = 0;
    let spinDeadline = 0;
    while (attempts < READ_ATTEMPTS) {
      const s1 = Atomics.load(i32, H.SEQ);
      if (s1 & 1) {
        const now = performance.now();
        if (spinDeadline === 0) spinDeadline = now + MAX_SPIN_MS;
        else if (now > spinDeadline) break;
        Atomics.wait(i32, H.SEQ, s1, 1);
        this.retries++;
        continue;
      }
      let value: T | undefined;
      let error: unknown;
      let threw = false;
      try {
        value = fn(this.v);
      } catch (e) {
        threw = true;
        error = e;
      }
      // Recheck with a read-modify-write, not a load: an acquire load lets the plain loads above
      // drift past it on weakly ordered CPUs (ARM64), which tears reads. The CAS stores the value
      // it found back unchanged, and it acts as a full barrier.
      if (Atomics.compareExchange(i32, H.SEQ, s1, s1) === s1) {
        if (threw) throw error;
        return value as T;
      }
      attempts++;
      this.retries++;
    }
    this.log?.error('SharedVFS contention', { attempts });
    throw novaError('ERR_INTERNAL', { detail: `SharedVFS contention: no consistent read after ${attempts} attempts` });
  }

  /** Raw entry at a physical path (no symlink handling), or null. Call inside {@link consistent}. */
  private entryAt(v: LayoutViews, path: string, content: boolean): SharedEntry | null {
    const bytes = utf8Encode(path);
    const idx = probe(v, fnv1a32(bytes), bytes);
    if (idx < 0) return null;
    const base = entryBase(idx);
    const flags = v.u32[(base + E.FLAGS) >> 2]!;
    if (!(flags & F.ACTIVE)) return null;
    const kind = flags & F.DIR ? 'dir' : flags & F.SYMLINK ? 'symlink' : 'file';
    const lazy = (flags & F.LAZY) !== 0;
    const size = v.u32[(base + E.CONTENT_LENGTH) >> 2]!;
    const entry: SharedEntry = {
      path,
      kind,
      mode: v.u32[(base + E.MODE) >> 2]!,
      inode: v.u32[(base + E.INODE) >> 2]!,
      mtimeMs: v.f64[(base + E.MTIME) >> 3]!,
      size,
      lazy,
    };
    const needBytes = kind === 'symlink' || (content && !lazy);
    if (needBytes) {
      const start = DATA_OFFSET + v.u32[(base + E.CONTENT_OFFSET) >> 2]!;
      if (start + size > DATA_OFFSET + v.dataCapacity) throw new RangeError('torn entry'); // retried by the seqlock
      const bytes = v.u8.slice(start, start + size);
      if (kind === 'symlink') entry.target = utf8Decode(bytes);
      else if (kind === 'dir') entry.listing = parseListing(bytes);
      else {
        entry.data = bytes;
        if (idx < MAX_ENTRIES) v.stamps[idx] = v.i32[H.READ_CLOCK]!;
      }
    }
    return entry;
  }

  /**
   * Resolves `path` (absolute) and returns its entry, or null when it is not in SharedVFS (an
   * ENOENT *candidate*: the caller still checks its overlay and lazy dirs, 07 §3.2).
   * Throws `ENOTDIR` / `ELOOP` like the kernel walker.
   */
  lookup(path: string, opts: LookupOptions = {}): SharedEntry | null {
    const follow = opts.follow ?? true;
    const content = opts.content ?? false;
    const syscall = opts.syscall ?? (follow ? 'stat' : 'lstat');
    return this.consistent((v) => {
      const r = resolvePath(path, follow, (p) => this.entryAt(v, p, false), syscall);
      if (!r.entry) return null;
      return content && r.entry.kind !== 'symlink' ? this.entryAt(v, r.path, true) : r.entry;
    });
  }

  /** `stat`/`lstat`. Throws `ENOENT` if absent. */
  stat(path: string, opts: { follow?: boolean } = {}): SharedEntry {
    const follow = opts.follow ?? true;
    const e = this.lookup(path, { follow });
    if (!e) throw systemError('ENOENT', follow ? 'stat' : 'lstat', path);
    return e;
  }

  /**
   * File bytes (a private copy). Throws `ENOENT`, `EISDIR`, or `ERR_SYNC_UNAVAILABLE` naming the
   * path when the content is `LAZY` (the worker's `WorkerVFS` resolves that through the kernel).
   */
  readFile(path: string): Uint8Array {
    const e = this.lookup(path, { content: true, syscall: 'open' });
    if (!e) throw systemError('ENOENT', 'open', path);
    if (e.kind === 'dir') throw systemError('EISDIR', 'read');
    if (e.lazy || !e.data) throw lazyError(path);
    return e.data;
  }

  /** Sorted names, or `{ name, kind }` entries. Throws `ENOENT` / `ENOTDIR`. */
  readdir(path: string, withTypes?: false): string[];
  readdir(path: string, withTypes: true): SharedDirent[];
  readdir(path: string, withTypes = false): string[] | SharedDirent[] {
    const e = this.lookup(path, { content: true, syscall: 'scandir' });
    if (!e) throw systemError('ENOENT', 'scandir', path);
    if (e.kind !== 'dir') throw systemError('ENOTDIR', 'scandir', path);
    const listing = e.listing ?? [];
    return withTypes ? listing.map(([name, t]) => ({ name, kind: LETTER_KIND[t] })) : listing.map(([name]) => name);
  }

  /** Symlink target. Throws `ENOENT`, or `EINVAL` for non-symlinks (Linux). */
  readlink(path: string): string {
    const e = this.lookup(path, { follow: false, syscall: 'readlink' });
    if (!e) throw systemError('ENOENT', 'readlink', path);
    if (e.kind !== 'symlink') throw systemError('EINVAL', 'readlink', path);
    return e.target ?? '';
  }

  /** True if the path exists in SharedVFS (following symlinks). Never throws. */
  exists(path: string): boolean {
    try {
      return this.lookup(path) !== null;
    } catch {
      return false;
    }
  }
}

/** Parses `name\ttype\n` lines. */
export function parseListing(bytes: Uint8Array): Array<[string, 'f' | 'd' | 'l']> {
  const out: Array<[string, 'f' | 'd' | 'l']> = [];
  if (bytes.byteLength === 0) return out;
  for (const line of utf8Decode(bytes).split('\n')) {
    if (!line) continue;
    const tab = line.lastIndexOf('\t');
    const t = line.slice(tab + 1);
    out.push([line.slice(0, tab), t === 'd' || t === 'l' ? t : 'f']);
  }
  return out;
}

/** Error for a synchronous read of content that is not available locally (S3.5 AC3). */
export function lazyError(path: string): NovaError {
  return novaError('ERR_SYNC_UNAVAILABLE', { api: `Synchronous read of '${path}'`, hint: 'Read it asynchronously first (fs.promises.readFile loads it into this process).' }, { path, syscall: 'open' });
}
