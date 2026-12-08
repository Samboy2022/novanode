/**
 * Path validation and lookup for `MemoryVolume` (07 §2.2, S2.1).
 *
 * Rules:
 *  1. Relative paths are joined to the caller's cwd **without** lexical normalisation.
 *  2. NUL → `ERR_INVALID_ARG_VALUE`; > 4,096 bytes or a segment > 255 bytes → `ENAMETOOLONG`.
 *  3. Every intermediate segment must be a directory (`ENOTDIR`) or a symlink, which is followed
 *     (more than 40 hops → `ELOOP`).
 *  4. The final segment is followed only when `follow` is true (`lstat`/`readlink`/`unlink` don't).
 *  5. `..` is applied to the *physical* directory reached so far, i.e. after symlink expansion:
 *     with `/a/link → /x/y`, `/a/link/../z` is `/x/z`.
 * A trailing slash means "must be a directory" and forces the last symlink to be followed (Linux).
 */
import { MAX_PATH_BYTES, MAX_SEGMENT_BYTES, MAX_SYMLINK_HOPS } from '../shared/constants';
import { nodeCodedError, systemError } from '../shared/errors';
import type { DirNode, VFSNode } from './nodes';

const encoder = new TextEncoder();

/** Result of a lookup. `node` is null when only the final segment is missing. */
export interface Resolved {
  node: VFSNode | null;
  /** Directory containing the final entry; null only for `/`. */
  parent: DirNode | null;
  /** Final entry name (`''` for `/`). */
  name: string;
  /** Canonical physical path of the final entry (symlinks in the directory part expanded). */
  path: string;
  /** The input ended in `/` (the result must be a directory). */
  trailingSlash: boolean;
}

/** How a lookup reports errors: Node's syscall name and the path as the caller gave it. */
export interface WalkErrorContext {
  syscall: string;
  /** Path shown in error messages (the caller's original argument). */
  display: string;
}

function quoteForNode(path: string): string {
  const escaped = path.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\0/g, '\\x00');
  return `'${escaped}'`;
}

/** Validates a path argument (rule 2). */
export function validatePath(path: string, ctx: WalkErrorContext): void {
  if (path.includes('\0')) {
    throw nodeCodedError('ERR_INVALID_ARG_VALUE', {
      name: 'path',
      reason: 'must be a string, Uint8Array, or URL without null bytes',
      received: quoteForNode(path),
    });
  }
  // Fast path: ASCII length is a lower bound on UTF-8 byte length.
  if (path.length > MAX_PATH_BYTES || encoder.encode(path).byteLength > MAX_PATH_BYTES) {
    throw systemError('ENAMETOOLONG', ctx.syscall, ctx.display);
  }
  for (const seg of path.split('/')) {
    if (seg.length > MAX_SEGMENT_BYTES / 4 && encoder.encode(seg).byteLength > MAX_SEGMENT_BYTES) {
      throw systemError('ENAMETOOLONG', ctx.syscall, ctx.display);
    }
  }
}

/** Splits into raw segments; a trailing slash becomes a final `.` marker. */
function segmentsOf(path: string): string[] {
  const parts = path.split('/').filter((s) => s.length > 0);
  if (path.length > 1 && path.endsWith('/')) parts.push('.');
  return parts;
}

const onlyDots = (pending: string[]): boolean => pending.every((s) => s === '.');

/**
 * Looks up `path` (absolute, or relative to `cwd`) from `root`.
 * Throws Node-shaped `ENOENT` / `ENOTDIR` / `ELOOP` / `ENAMETOOLONG` errors.
 */
export function walk(root: DirNode, path: string, cwd: string, follow: boolean, ctx: WalkErrorContext): Resolved {
  validatePath(path, ctx);
  const trailingSlash = path.length > 1 && path.endsWith('/');
  const input = path.startsWith('/') ? path : `${cwd}/${path}`;
  // Pending segments are consumed from the end, so store them reversed.
  const pending = segmentsOf(input).reverse();
  const names: string[] = [];
  const dirs: DirNode[] = [root];
  let hops = 0;

  while (pending.length > 0) {
    const seg = pending.pop()!;
    if (seg === '.') continue;
    if (seg === '..') {
      if (dirs.length > 1) {
        dirs.pop();
        names.pop();
      }
      continue;
    }
    const dir = dirs[dirs.length - 1]!;
    const child = dir.children.get(seg);
    const isFinal = onlyDots(pending);

    if (!child) {
      if (!isFinal) throw systemError('ENOENT', ctx.syscall, ctx.display);
      return { node: null, parent: dir, name: seg, path: joinNames(names, seg), trailingSlash };
    }
    if (child.kind === 'symlink' && (!isFinal || follow || pending.length > 0)) {
      if (++hops > MAX_SYMLINK_HOPS) throw systemError('ELOOP', ctx.syscall, ctx.display);
      if (child.target.length === 0) throw systemError('ENOENT', ctx.syscall, ctx.display);
      if (child.target.startsWith('/')) {
        dirs.length = 1;
        names.length = 0;
      }
      const targetSegs = segmentsOf(child.target);
      for (let i = targetSegs.length - 1; i >= 0; i--) pending.push(targetSegs[i]!);
      continue;
    }
    if (child.kind === 'dir') {
      if (isFinal) return { node: child, parent: dir, name: seg, path: joinNames(names, seg), trailingSlash };
      dirs.push(child);
      names.push(seg);
      continue;
    }
    // A file (or a symlink not followed) with more segments after it.
    if (!isFinal || pending.length > 0) throw systemError('ENOTDIR', ctx.syscall, ctx.display);
    return { node: child, parent: dir, name: seg, path: joinNames(names, seg), trailingSlash };
  }

  // Ended on a directory reached through `.`/`..`/symlink expansion (or on `/`).
  const node = dirs[dirs.length - 1]!;
  const parent = dirs.length > 1 ? dirs[dirs.length - 2]! : null;
  const name = names.length > 0 ? names[names.length - 1]! : '';
  return { node, parent, name, path: names.length > 0 ? `/${names.join('/')}` : '/', trailingSlash };
}

function joinNames(names: string[], last: string): string {
  return names.length > 0 ? `/${names.join('/')}/${last}` : `/${last}`;
}
