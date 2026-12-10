/**
 * `node:path` (10 §2, S6.3).
 *
 * The posix implementation already exists in `src/shared/path.ts` (P5.T1 built it for the module
 * resolver, and it is cross-checked against real Node by the resolver fixtures). This module is the
 * thin `node:path` surface over it plus what packages actually touch:
 *
 * - `path.posix` is the same object; `path.win32` is a real (if rarely exercised) implementation,
 *   because packages reference it explicitly rather than probing `process.platform`.
 * - `path.matchesGlob` (Node 22) is built on `glob` for the same reason `fs.glob` is.
 * - `_makeLong` is `toNamespacedPath`, which Node aliases for internal callers.
 */
import { createPosixPath, type ParsedPath, type PosixPath } from '../../shared/path';
import { globToRegExp } from './glob';

/** `node:path` exports (posix-flavoured, as `process.platform === 'linux'` implies). */
export interface PathBuiltin extends PosixPath {
  posix: PosixPath;
  win32: PathImpl;
  matchesGlob(path: string, pattern: string): boolean;
  _makeLong(path: string): string;
}

/** A path implementation whose separator is not fixed to `/` (`path.win32`). */
export interface PathImpl extends Omit<PosixPath, 'sep' | 'delimiter'> {
  readonly sep: string;
  readonly delimiter: string;
}

/** Builds `node:path` for a process whose working directory is `cwd()`. */
export function createPathBuiltin(cwd: () => string): PathBuiltin {
  // `path` *is* the posix implementation with extra members, so `path.posix === path` like Node
  // on a posix host. `createPosixPath` returns a fresh object, so extending it is safe.
  const posix = createPosixPath(cwd);
  const builtin: PathBuiltin = Object.assign(posix, {
    posix,
    win32: createWin32Path(cwd),
    /** Node 22 `path.matchesGlob`; the glob→RegExp conversion is shared with `fs.glob`. */
    matchesGlob(path: string, pattern: string): boolean {
      return globToRegExp(pattern).test(path);
    },
    _makeLong: (path: string) => posix.toNamespacedPath(path),
  }) as PathBuiltin;
  return builtin;
}

/**
 * A minimal `path.win32`.
 *
 * Deliberately small: packages use it to *format* or *inspect* Windows paths in data they were
 * given, not to touch the filesystem, so the separator and drive-letter handling matter far more
 * than every edge case. Anything ambiguous answers the way Node's win32 does for the common forms.
 */
function createWin32Path(cwd: () => string): PathImpl {
  const sep = '\\' as const;
  const isWinAbs = (p: string): boolean => /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
  const normalise = (p: string): string => {
    const drive = /^([a-zA-Z]:)/.exec(p)?.[1] ?? '';
    const rest = drive ? p.slice(drive.length) : p;
    const segments = rest.split(/[\\/]+/);
    const out: string[] = [];
    for (const seg of segments) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
        else if (!drive && !isWinAbs(p)) out.push('..');
        continue;
      }
      out.push(seg);
    }
    const joined = out.join(sep);
    if (drive) return `${drive}${sep}${joined}`;
    return (isWinAbs(p) ? sep : '') + joined;
  };
  const dirname = (p: string): string => {
    const idx = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
    if (idx === -1) return '.';
    if (idx === 0) return sep;
    const head = p.slice(0, idx);
    return /^[a-zA-Z]:$/.test(head) ? `${head}${sep}` : head;
  };
  const basename = (p: string, suffix?: string): string => {
    const idx = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
    let base = p.slice(idx + 1);
    if (suffix && base.endsWith(suffix) && base !== suffix) base = base.slice(0, -suffix.length);
    return base;
  };
  const extname = (p: string): string => {
    const base = basename(p);
    const dot = base.lastIndexOf('.');
    return dot <= 0 ? '' : base.slice(dot);
  };
  const parsed = (p: string): ParsedPath => {
    const root = /^([a-zA-Z]:[\\/]|\\\\)/.exec(p)?.[1] ?? (p.startsWith('\\') ? sep : '');
    const dir = dirname(p);
    const base = basename(p);
    const ext = extname(p);
    return { root, dir: dir === '.' && !root ? '' : dir, base, ext, name: ext ? base.slice(0, -ext.length) : base };
  };
  return {
    sep,
    delimiter: ';',
    resolve: (...segments: string[]) => {
      const joined = segments.filter(Boolean).join(sep);
      const normalised = normalise(joined);
      // Resolve against the process cwd (which is a posix-style VFS path) only when nothing in the
      // arguments made the result absolute, mirroring Node's win32 `resolve` contract.
      if (isWinAbs(normalised)) return normalised;
      return normalise(`${cwd()}${sep}${normalised}`);
    },
    normalize: normalise,
    isAbsolute: isWinAbs,
    join: (...segments: string[]) => normalise(segments.filter(Boolean).join(sep)),
    relative: (from: string, to: string) => {
      const a = normalise(from).split(sep).filter(Boolean);
      const b = normalise(to).split(sep).filter(Boolean);
      let i = 0;
      while (i < a.length && i < b.length && a[i] === b[i]) i++;
      return [...Array(a.length - i).fill('..'), ...b.slice(i)].join(sep);
    },
    toNamespacedPath: (p: string) => (p.startsWith('\\\\') ? `\\\\?\\UNC\\${p.slice(2)}` : `\\\\?\\${p}`),
    dirname,
    basename,
    extname,
    format: (obj) => {
      const dir = obj.dir ?? obj.root ?? '';
      const base = obj.base ?? `${obj.name ?? ''}${obj.ext ?? ''}`;
      return dir && dir !== '.' ? `${dir}${sep}${base}` : base;
    },
    parse: parsed,
  };
}
