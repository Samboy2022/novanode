/**
 * Per-process file descriptor table, kernel side (07 §2.7, FR-2.9, S2.2).
 *
 * - fds start at 3 (0–2 are stdio) and reuse the lowest free number, like POSIX.
 * - An fd tracks its **inode**, not its path: after `rename` it keeps working on the same file
 *   (the table follows `renamed` results from the volume's `op` events).
 * - Writes go through `MemoryVolume.apply` (single writer, events, budget). If the file has been
 *   unlinked, reads and writes still hit the detached node, as on Linux.
 * - At most 1,024 descriptors including stdio → `EMFILE`; unknown fds → `EBADF`.
 */
import { FIRST_FD, MAX_FDS } from '../shared/constants';
import { systemError } from '../shared/errors';
import type { FileNode, Inode } from './nodes';
import { nodeAt, type OpContext } from './operations';
import type { MemoryVolume, StatResult, Unsubscribe } from './memory-volume';

/** Node's string open flags. */
export type OpenFlags = 'r' | 'rs' | 'sr' | 'r+' | 'rs+' | 'sr+' | 'w' | 'wx' | 'xw' | 'w+' | 'wx+' | 'xw+' | 'a' | 'ax' | 'xa' | 'as' | 'sa' | 'a+' | 'ax+' | 'xa+' | 'as+' | 'sa+';

interface ParsedFlags {
  read: boolean;
  write: boolean;
  create: boolean;
  exclusive: boolean;
  truncate: boolean;
  append: boolean;
}

/** One open file. */
export interface FdEntry {
  /** Physical path the fd was opened at (updated on rename). */
  path: string;
  inode: Inode;
  flags: OpenFlags;
  position: number;
  append: boolean;
}

interface InternalEntry extends FdEntry {
  node: FileNode;
  canRead: boolean;
  canWrite: boolean;
}

/** Parses Node's string flags (`fs.open` documentation). */
export function parseFlags(flags: string): ParsedFlags {
  const f = flags.replace(/s/g, '');
  const base = f.replace('x', '');
  const exclusive = f.includes('x');
  switch (base) {
    case 'r':
      return { read: true, write: false, create: false, exclusive: false, truncate: false, append: false };
    case 'r+':
      return { read: true, write: true, create: false, exclusive: false, truncate: false, append: false };
    case 'w':
      return { read: false, write: true, create: true, exclusive, truncate: true, append: false };
    case 'w+':
      return { read: true, write: true, create: true, exclusive, truncate: true, append: false };
    case 'a':
      return { read: false, write: true, create: true, exclusive, truncate: false, append: true };
    case 'a+':
      return { read: true, write: true, create: true, exclusive, truncate: false, append: true };
    default:
      throw systemError('EINVAL', 'open', flags);
  }
}

/** Kernel-side fd table for one process. */
export class FdTable {
  private readonly entries = new Map<number, InternalEntry>();
  private readonly off: Unsubscribe;

  constructor(
    private readonly volume: MemoryVolume,
    private readonly ctx: OpContext,
    private readonly maxFds = MAX_FDS,
  ) {
    this.off = volume.on('op', (_op, result) => {
      const moved = result.renamed;
      if (!moved) return;
      for (const e of this.entries.values()) {
        if (e.path === moved.from) e.path = moved.to;
        else if (e.path.startsWith(`${moved.from}/`)) e.path = moved.to + e.path.slice(moved.from.length);
      }
    });
  }

  /** Number of open descriptors (excluding stdio). */
  get size(): number {
    return this.entries.size;
  }

  /** Opens `path` and returns the lowest free fd ≥ 3. */
  open(path: string, flags: OpenFlags = 'r', mode = 0o666): number {
    const f = parseFlags(flags);
    if (this.entries.size + FIRST_FD >= this.maxFds) throw systemError('EMFILE', 'open', path);
    const exists = this.volume.exists(path);
    if (f.create && f.exclusive) {
      this.volume.apply({ op: 'write', path, data: new Uint8Array(0), flag: 'wx', mode }, this.ctx);
    } else if (f.create && !exists) {
      this.volume.apply({ op: 'write', path, data: new Uint8Array(0), flag: 'w', mode }, this.ctx);
    } else if (!exists) {
      // Produces the right ENOENT / ENOTDIR / ELOOP from the lookup.
      this.volume.core.existing(path, true, 'open', this.ctx.cwd);
    }
    const r = this.volume.core.existing(path, true, 'open', this.ctx.cwd);
    if (r.node.kind === 'dir') {
      if (f.write) throw systemError('EISDIR', 'open', path);
    } else if (r.node.kind !== 'file') {
      throw systemError('EINVAL', 'open', path);
    }
    if (f.truncate && exists && r.node.kind === 'file' && r.node.content.byteLength > 0) {
      this.volume.apply({ op: 'truncate', path: r.path, len: 0 }, this.ctx);
    }
    let fd = FIRST_FD;
    while (this.entries.has(fd)) fd++;
    const node = r.node as FileNode;
    this.entries.set(fd, {
      path: r.path,
      inode: node.inode,
      flags,
      position: 0,
      append: f.append,
      node,
      canRead: f.read,
      canWrite: f.write,
    });
    return fd;
  }

  private entry(fd: number, syscall: string): InternalEntry {
    const e = this.entries.get(fd);
    if (!e) throw systemError('EBADF', syscall);
    return e;
  }

  /** Public view of an fd entry (no node reference). */
  get(fd: number): FdEntry {
    const { path, inode, flags, position, append } = this.entry(fd, 'fstat');
    return { path, inode, flags, position, append };
  }

  /** Reads up to `length` bytes at `position` (or the current position, which then advances). */
  read(fd: number, length: number, position: number | null = null): Uint8Array {
    const e = this.entry(fd, 'read');
    if (!e.canRead) throw systemError('EBADF', 'read');
    if (e.node.kind !== 'file') throw systemError('EISDIR', 'read');
    const start = position ?? e.position;
    const bytes = e.node.content.subarray(Math.min(start, e.node.content.byteLength), Math.min(start + length, e.node.content.byteLength));
    if (position === null) e.position = start + bytes.byteLength;
    return bytes;
  }

  /** Writes `data` at `position` (or the current position / end in append mode). Returns bytes written. */
  write(fd: number, data: Uint8Array, position: number | null = null): number {
    const e = this.entry(fd, 'write');
    if (!e.canWrite) throw systemError('EBADF', 'write');
    const old = e.node.content;
    const start = e.append ? old.byteLength : (position ?? e.position);
    const next = new Uint8Array(Math.max(old.byteLength, start + data.byteLength));
    next.set(old, 0);
    next.set(data, start);
    if (nodeAt(this.volume.core, e.path) === e.node) {
      this.volume.apply({ op: 'write', path: e.path, data: next, flag: 'w' }, this.ctx);
    } else {
      // Unlinked while open: the data lives on in the detached node until close (Linux semantics).
      e.node.content = next;
    }
    if (position === null || e.append) e.position = start + data.byteLength;
    return data.byteLength;
  }

  /** `fstat`: stats the open inode even if it was renamed or unlinked. */
  fstat(fd: number): StatResult {
    return this.volume.statNode(this.entry(fd, 'fstat').node);
  }

  /**
   * The whole current content of the open inode.
   *
   * Needed because a descriptor keeps working after `unlink`, when there is no path left to read.
   * Returns the node's buffer (immutable by construction: `content` is replaced, never written in
   * place), so callers must copy before mutating.
   */
  readAll(fd: number): Uint8Array {
    const e = this.entry(fd, 'read');
    if (!e.canRead) throw systemError('EBADF', 'read');
    if (e.node.kind !== 'file') throw systemError('EISDIR', 'read');
    return e.node.content;
  }

  /**
   * `ftruncate`: resizes the open inode.
   *
   * Goes through `apply` while the node is still at its path (so the change is journaled and
   * mirrored); once unlinked, the detached node is resized directly, as Linux keeps the inode alive
   * until the last descriptor closes.
   */
  truncate(fd: number, len = 0): void {
    const e = this.entry(fd, 'ftruncate');
    if (!e.canWrite) throw systemError('EBADF', 'write');
    if (e.node.kind !== 'file') throw systemError('EISDIR', 'write');
    if (len < 0) throw systemError('EINVAL', 'ftruncate');
    if (nodeAt(this.volume.core, e.path) === e.node) {
      this.volume.apply({ op: 'truncate', path: e.path, len }, this.ctx);
      return;
    }
    const next = new Uint8Array(len);
    next.set(e.node.content.subarray(0, Math.min(len, e.node.content.byteLength)));
    this.volume.core.setContent(e.node, next);
  }

  /** The path this descriptor was opened on (diagnostics and `FileHandle.path`). */
  pathOf(fd: number): string {
    return this.entry(fd, 'fstat').path;
  }

  close(fd: number): void {
    if (!this.entries.delete(fd)) throw systemError('EBADF', 'close');
  }

  /** Closes everything (process exit) and stops tracking renames. */
  closeAll(): void {
    this.entries.clear();
    this.off();
  }
}
