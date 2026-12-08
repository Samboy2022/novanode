/**
 * Filesystem nodes (05 §4.1, 07 §2, S2.1).
 *
 * Nodes are plain objects owned by `MemoryVolume`. File `content` arrays are **never mutated in
 * place**: every write stores a new array. That makes decoded snapshot views (`subarray`s of one
 * buffer) copy-on-write for free, and lets `readFile` hand out views safely.
 */
import type { Inode } from '../shared/vfs-types';

export type { Inode };

/** File-type bits of `mode` (Linux `S_IF*`). */
export const S_IFMT = 0o170000;
export const S_IFREG = 0o100000;
export const S_IFDIR = 0o040000;
export const S_IFLNK = 0o120000;
export const S_IFCHR = 0o020000;
/** Permission + setuid/setgid/sticky bits. */
export const PERM_MASK = 0o7777;

/** Fields shared by every node (05 §4.1). */
export interface BaseNode {
  inode: Inode;
  /** Full mode: file-type bits | permission bits. */
  mode: number;
  uid: 1000;
  gid: 1000;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
  nlink: number;
}

export interface FileNode extends BaseNode {
  kind: 'file';
  /** Immutable: replaced, never written in place. */
  content: Uint8Array;
}

export interface DirNode extends BaseNode {
  kind: 'dir';
  children: Map<string, VFSNode>;
}

export interface SymlinkNode extends BaseNode {
  kind: 'symlink';
  /** Stored exactly as given (may be relative or dangling). */
  target: string;
}

export type VFSNode = FileNode | DirNode | SymlinkNode;

/** Hands out inode numbers, starting at 2 (1 is reserved, as on ext filesystems). */
export class InodeAllocator {
  private next: number;

  constructor(start = 2) {
    this.next = start;
  }

  allocate(): Inode {
    return this.next++;
  }

  /** The next number that would be handed out (persisted for restore). */
  peek(): Inode {
    return this.next;
  }
}

function base(inode: Inode, mode: number, now: number, nlink: number): BaseNode {
  return { inode, mode, uid: 1000, gid: 1000, atimeMs: now, mtimeMs: now, ctimeMs: now, birthtimeMs: now, nlink };
}

/** New regular file (or character device when `type` is `S_IFCHR`). */
export function createFile(inode: Inode, perm: number, now: number, content: Uint8Array = new Uint8Array(0), type = S_IFREG): FileNode {
  return { ...base(inode, type | (perm & PERM_MASK), now, 1), kind: 'file', content };
}

/** New directory (`nlink` 2: its entry in the parent plus its own `.`). */
export function createDir(inode: Inode, perm: number, now: number): DirNode {
  return { ...base(inode, S_IFDIR | (perm & PERM_MASK), now, 2), kind: 'dir', children: new Map() };
}

/** New symlink; mode is always 0777 on Linux. */
export function createSymlink(inode: Inode, target: string, now: number): SymlinkNode {
  return { ...base(inode, S_IFLNK | 0o777, now, 1), kind: 'symlink', target };
}

/** True for character devices (`/dev/null`, …), which the fs polyfill handles specially. */
export function isCharDevice(node: VFSNode): boolean {
  return (node.mode & S_IFMT) === S_IFCHR;
}

/** Size as `stat` reports it: bytes for files, target length for symlinks, 4096 for dirs. */
export function nodeSize(node: VFSNode): number {
  if (node.kind === 'file') return node.content.byteLength;
  if (node.kind === 'symlink') return new TextEncoder().encode(node.target).byteLength;
  return 4096;
}
