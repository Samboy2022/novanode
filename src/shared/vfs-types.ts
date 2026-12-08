/**
 * Filesystem types shared by kernel and workers (05 §4.1, 07 §2). They live in `shared` because the
 * worker protocol carries `VfsOp`s; the implementation (MemoryVolume) lives in `src/vfs`.
 */

/** Inode number. */
export type Inode = number;

/** The only way to mutate the filesystem (golden rule 1, 07 §2.1). */
export type VfsOp =
  | { op: 'write'; path: string; data: Uint8Array; mode?: number; flag?: 'w' | 'a' | 'wx' }
  | { op: 'mkdir'; path: string; recursive: boolean; mode?: number }
  | { op: 'rm'; path: string; recursive: boolean; force: boolean }
  | { op: 'rmdir'; path: string }
  | { op: 'rename'; from: string; to: string }
  | { op: 'symlink'; target: string; path: string }
  | { op: 'link'; existing: string; path: string }
  | { op: 'chmod'; path: string; mode: number }
  | { op: 'utimes'; path: string; atimeMs: number; mtimeMs: number }
  | { op: 'truncate'; path: string; len: number };

/** File type letter used in snapshots and SharedVFS dir listings (07 §3, §5). */
export type NodeKindLetter = 'f' | 'd' | 'l';
