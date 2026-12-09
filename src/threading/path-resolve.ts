/**
 * Worker-side path resolution over a flat `physical path → entry` store (SharedVFS or a degraded
 * snapshot). Same rules as the kernel walker (07 §2.2): intermediate symlinks are followed (40
 * hops → `ELOOP`), `..` is applied after symlink expansion, a file in the middle → `ENOTDIR`, a
 * trailing slash requires a directory.
 *
 * Fast path: stores only contain physical paths, so a direct hit on a clean absolute path is
 * already the answer (no prefix can be a symlink, or the entry would not exist there).
 */
import { MAX_SYMLINK_HOPS } from '../shared/constants';
import { systemError } from '../shared/errors';

/** Minimal view of an entry needed to walk paths. */
export interface WalkEntry {
  kind: 'file' | 'dir' | 'symlink';
  /** Symlink target (only read for symlinks). */
  target?: string;
}

/** Result of a walk. `entry` null = not found (an ENOENT candidate). */
export interface WalkResult<T extends WalkEntry> {
  /** Physical path of the final component (best effort when a parent is missing). */
  path: string;
  entry: T | null;
  /** True when a directory component (not the last one) was missing. */
  parentMissing: boolean;
}

function isClean(path: string): boolean {
  if (path.length === 0 || path.charCodeAt(0) !== 47 /* / */) return false;
  if (path.length > 1 && path.endsWith('/')) return false;
  return !path.includes('//') && !path.includes('/./') && !path.includes('/../') && !path.endsWith('/.') && !path.endsWith('/..');
}

/**
 * Resolves an **absolute** path. `get(physicalPath)` returns the stored entry or null; `follow`
 * decides whether a final symlink is followed. Errors use `syscall` and the caller's `display` path.
 */
export function resolvePath<T extends WalkEntry>(
  path: string,
  follow: boolean,
  get: (physical: string) => T | null,
  syscall: string,
  display = path,
): WalkResult<T> {
  if (isClean(path)) {
    const hit = get(path);
    if (hit && (hit.kind !== 'symlink' || !follow)) return { path, entry: hit, parentMissing: false };
  }
  const trailingSlash = path.length > 1 && path.endsWith('/');
  const pending = path.split('/').reverse();
  const stack: string[] = [];
  let current: T | null = null;
  let hops = 0;
  while (pending.length > 0) {
    const seg = pending.pop()!;
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      stack.pop();
      current = null;
      continue;
    }
    const candidate = `/${[...stack, seg].join('/')}`;
    const entry = get(candidate);
    const last = !pending.some((s) => s !== '' && s !== '.');
    if (!entry) {
      if (last) return { path: candidate, entry: null, parentMissing: false };
      const rest = pending.reverse().filter((s) => s !== '' && s !== '.');
      return { path: `${candidate}/${rest.join('/')}`, entry: null, parentMissing: true };
    }
    if (entry.kind === 'symlink' && (!last || follow || trailingSlash)) {
      if (++hops > MAX_SYMLINK_HOPS) throw systemError('ELOOP', syscall, display);
      const target = entry.target ?? '';
      if (target.startsWith('/')) stack.length = 0;
      for (const s of target.split('/').reverse()) pending.push(s);
      current = null;
      continue;
    }
    if (entry.kind === 'file' && !last) throw systemError('ENOTDIR', syscall, display);
    stack.push(seg);
    current = entry;
  }
  if (stack.length === 0) {
    const root = get('/');
    return { path: '/', entry: root, parentMissing: false };
  }
  const physical = `/${stack.join('/')}`;
  const entry = current ?? get(physical);
  if (entry && trailingSlash && entry.kind === 'file') throw systemError('ENOTDIR', syscall, display);
  return { path: physical, entry, parentMissing: false };
}
