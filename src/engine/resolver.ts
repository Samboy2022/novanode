/**
 * `ModuleResolver` (worker): Node 22 module resolution algorithm over `WorkerVFS` (09 §3, FR-5.1, S5.1).
 *
 * Resolution steps (09 §3.1):
 *   1. Builtins (`node:fs` / `fs`) → `{ id: 'node:fs', format: 'builtin' }`; unknown `node:*` → `ERR_UNKNOWN_BUILTIN_MODULE`.
 *   2. Package polyfill overrides (`esbuild`, `rollup`, `rollup/parseAst`, `rolldown`, `lightningcss`,
 *      `@tailwindcss/oxide`, `fsevents`) — matched **only after** confirming the real package exists in `node_modules`.
 *   3. `#imports` via the nearest `package.json` `imports` field (`resolve.exports` `imports()`).
 *   4. Relative / absolute / `file://` probing (exact → extensions → directory `main` (CJS) / `index`).
 *   5. Bare specifiers (`pkg`, `@scope/pkg/sub`): self-reference → `node_modules` walk → `exports` (`resolve.exports`
 *      with conditions `['node', mode, 'module-sync', 'default', ...userConditions]`) or legacy `main` / probing.
 *   6. Symlink realpath (`--preserve-symlinks` opt-out).
 *   7. Format detection (`.mjs/.mts` → esm, `.cjs/.cts` → cjs, `.js/.ts/.jsx/.tsx` → nearest `package.json#type`, `.json`, `.node`).
 *   8. `resolutionCache` + `pkgJsonCache`, invalidated by prefix on `vfs-sync` / `vfs-invalidate`.
 */
import { exports as resolveExports, imports as resolveImports, type Package } from 'resolve.exports';
import { utf8Decode } from '../shared/encoding';
import { nodeCodedError } from '../shared/errors';
import type { Logger } from '../shared/logger';
import { posix } from '../shared/path';

/** Module formats supported by the script engine (09 §2). */
export type ModuleFormat = 'cjs' | 'esm' | 'json' | 'builtin' | 'wasm' | 'addon';

/** Caller resolution mode (09 §3.1). */
export type ResolutionMode = 'require' | 'import';

/** Metadata attached when a bare specifier resolves to a NovaNode package polyfill (09 §3.1 step 2, 13 §3.1). */
export interface PolyfillMatch {
  name: string;
  packageDir: string;
  version: string;
}

/** Result returned by {@link ModuleResolver.resolve}. */
export interface ResolvedModule {
  id: string;
  format: ModuleFormat;
  polyfill?: PolyfillMatch;
}

/** Minimal synchronous filesystem interface satisfied by both `WorkerVFS` and `MemoryVolume`. */
export interface ResolverFs {
  stat(path: string): { kind: 'file' | 'dir' | 'symlink' | 'chardev' };
  readFile(path: string): Uint8Array;
  realpath(path: string): string;
}

/** Extension probe order (09 §3.1 step 4). */
export const PROBE_EXTENSIONS = [
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.jsx',
  '.json',
  '.node',
] as const;

/** Canonical Node 22 built-in module names (bare + `node:`-prefixed, 10 §2). */
export const BARE_BUILTINS: ReadonlySet<string> = new Set([
  'assert',
  'assert/strict',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'dns/promises',
  'domain',
  'events',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'inspector',
  'inspector/promises',
  'module',
  'net',
  'os',
  'path',
  'path/posix',
  'path/win32',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'readline/promises',
  'repl',
  'stream',
  'stream/consumers',
  'stream/promises',
  'stream/web',
  'string_decoder',
  'sys',
  'timers',
  'timers/promises',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'util/types',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

/** Built-ins available only with the `node:` prefix in Node 22 (10 §2). */
export const PREFIXED_ONLY_BUILTINS: ReadonlySet<string> = new Set(['sqlite', 'test', 'sea']);

/** Default package specifiers intercepted by NovaNode polyfills once present in `node_modules` (09 §3.1 step 2, 13 §3.1). */
export const DEFAULT_PACKAGE_POLYFILLS: ReadonlySet<string> = new Set([
  'esbuild',
  'rollup',
  'rollup/parseAst',
  'rolldown',
  'lightningcss',
  '@tailwindcss/oxide',
  'fsevents',
]);

/** Computes `Module._nodeModulePaths(fromDir)` walking up to `/` (09 §2, S5.2 AC2). */
export function nodeModulePaths(fromDir: string): string[] {
  const abs = posix.resolve('/', fromDir);
  if (abs === '/') return ['/node_modules'];
  const parts = abs.split('/').filter(Boolean);
  const paths: string[] = [];
  for (let i = parts.length; i > 0; i--) {
    if (parts[i - 1] === 'node_modules') continue;
    paths.push(`/${parts.slice(0, i).join('/')}/node_modules`);
  }
  paths.push('/node_modules');
  return paths;
}

/** Converts a `file://` URL to a POSIX path. */
export function fileUrlToPosixPath(fileUrl: string): string {
  const u = new URL(fileUrl);
  if (u.protocol !== 'file:') {
    throw nodeCodedError('ERR_INVALID_ARG_VALUE', { name: 'path', reason: 'must be a file URL', received: fileUrl });
  }
  return decodeURIComponent(u.pathname);
}

/** Options for {@link ModuleResolver}. */
export interface ModuleResolverOptions {
  fs: ResolverFs;
  logger?: Logger;
  /** Extra export conditions (`--conditions`, e.g. `['development']`, 09 §3.1 step 5). */
  conditions?: readonly string[];
  /** Keep symlink paths instead of calling `realpath` (`--preserve-symlinks`, 09 §3.1 step 6). */
  preserveSymlinks?: boolean;
  /** Additional or replacement package polyfill specifiers. */
  packagePolyfills?: ReadonlySet<string>;
  /** Additional built-in module names (05 §7 `builtins` extension point). */
  extraBuiltins?: ReadonlySet<string>;
}

interface PackageScope {
  dir: string;
  pkgJsonPath: string;
  json: Record<string, unknown>;
}

const normSlashes = (p: string): string => (p.includes('\\') ? p.split('\\').join('/') : p);

function isValidExportTarget(target: string): boolean {
  if (!target.startsWith('./') || target.length <= 2) return false;
  const segments = target.slice(2).split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg.toLowerCase() === 'node_modules') return false;
  }
  return true;
}

function splitBareSpecifier(specifier: string): { pkgName: string; subpath: string } | null {
  if (specifier.startsWith('@')) {
    const first = specifier.indexOf('/');
    if (first === -1 || first === specifier.length - 1) return null;
    const second = specifier.indexOf('/', first + 1);
    if (second === -1) return { pkgName: specifier, subpath: '.' };
    return { pkgName: specifier.slice(0, second), subpath: `./${specifier.slice(second + 1)}` };
  }
  const slash = specifier.indexOf('/');
  if (slash === -1) return { pkgName: specifier, subpath: '.' };
  return { pkgName: specifier.slice(0, slash), subpath: `./${specifier.slice(slash + 1)}` };
}

function moduleNotFoundError(specifier: string, parentPath: string, mode: ResolutionMode): Error & { code: string } {
  const code = mode === 'import' ? 'ERR_MODULE_NOT_FOUND' : 'MODULE_NOT_FOUND';
  const msg =
    mode === 'import'
      ? `Cannot find module '${specifier}' imported from ${parentPath}`
      : `Cannot find module '${specifier}'`;
  const err = new Error(msg) as Error & { code: string };
  err.code = code;
  return err;
}

function importNotDefinedError(specifier: string, pkgJsonPath: string, parentPath: string): TypeError & { code: string } {
  const err = new TypeError(
    `Package import specifier "${specifier}" is not defined in package ${pkgJsonPath} imported from ${parentPath}`,
  ) as TypeError & { code: string };
  err.code = 'ERR_PACKAGE_IMPORT_NOT_DEFINED';
  return err;
}

/**
 * Node 22 compatible module resolver backed by `WorkerVFS` (09 §3, S5.1).
 */
export class ModuleResolver {
  private readonly fs: ResolverFs;
  private readonly log: Logger | undefined;
  private readonly userConditions: readonly string[];
  private readonly preserveSymlinks: boolean;
  private readonly packagePolyfills: ReadonlySet<string>;
  private readonly extraBuiltins: ReadonlySet<string>;

  private readonly resolutionCache = new Map<string, ResolvedModule>();
  private readonly pkgJsonCache = new Map<string, Record<string, unknown> | null>();
  private readonly scopeCache = new Map<string, PackageScope | null>();

  constructor(opts: ModuleResolverOptions) {
    this.fs = opts.fs;
    this.log = opts.logger?.child('resolver');
    this.userConditions = opts.conditions ?? [];
    this.preserveSymlinks = opts.preserveSymlinks ?? false;
    this.packagePolyfills = opts.packagePolyfills ?? DEFAULT_PACKAGE_POLYFILLS;
    this.extraBuiltins = opts.extraBuiltins ?? new Set();
  }

  /** Number of cached resolution entries (diagnostics, tests). */
  get cacheSize(): number {
    return this.resolutionCache.size;
  }

  /**
   * Resolves `specifier` imported/required from `parentPath` (a file path or directory, 09 §3.1).
   */
  resolve(specifier: string, parentPath: string, mode: ResolutionMode = 'require'): ResolvedModule {
    if (!specifier) throw moduleNotFoundError(specifier, parentPath, mode);

    // 1. Builtins (`node:fs` or bare `fs`).
    if (specifier.startsWith('node:')) {
      const name = specifier.slice(5);
      if (BARE_BUILTINS.has(name) || PREFIXED_ONLY_BUILTINS.has(name) || this.extraBuiltins.has(name)) {
        return { id: `node:${name}`, format: 'builtin' };
      }
      throw nodeCodedError('ERR_UNKNOWN_BUILTIN_MODULE', { name: specifier });
    }
    if (BARE_BUILTINS.has(specifier) || this.extraBuiltins.has(specifier)) {
      return { id: `node:${specifier}`, format: 'builtin' };
    }

    const parentDir = this.parentDirectory(parentPath);
    const cacheKey = `${parentDir}\0${specifier}\0${mode}`;
    const hit = this.resolutionCache.get(cacheKey);
    if (hit !== undefined) return hit;

    const result = this.resolveUncached(specifier, parentPath, parentDir, mode);
    this.resolutionCache.set(cacheKey, result);
    return result;
  }

  /**
   * Clears cached resolution and `package.json` entries affected by changed paths or a prefix
   * (`vfs-sync` / `vfs-invalidate`, 09 §3.1 step 8, S5.1 AC3).
   */
  invalidate(pathsOrPrefix: string | Iterable<string>): void {
    const rawList = typeof pathsOrPrefix === 'string' ? [pathsOrPrefix] : [...pathsOrPrefix];
    if (rawList.length === 0) return;

    let touchesPkgOrModules = false;
    const prefixes: string[] = [];
    for (const raw of rawList) {
      const p = posix.normalize(raw);
      if (p === '/') {
        this.clearCaches();
        return;
      }
      if (p.endsWith('/package.json') || p.includes('/node_modules')) touchesPkgOrModules = true;
      const kind = this.kindOf(p);
      prefixes.push(kind === 'dir' ? p : posix.dirname(p));
      this.pkgJsonCache.delete(p);
    }

    if (touchesPkgOrModules) {
      this.pkgJsonCache.clear();
      this.scopeCache.clear();
      this.resolutionCache.clear();
      return;
    }

    this.scopeCache.clear();
    const matchesPrefix = (target: string) =>
      prefixes.some((pre) => pre === '/' || target === pre || target.startsWith(`${pre}/`));

    for (const key of [...this.pkgJsonCache.keys()]) {
      if (matchesPrefix(key)) this.pkgJsonCache.delete(key);
    }
    for (const [key, val] of [...this.resolutionCache.entries()]) {
      const nul = key.indexOf('\0');
      const parentDir = key.slice(0, nul);
      if (matchesPrefix(parentDir) || matchesPrefix(val.id)) {
        this.resolutionCache.delete(key);
      }
    }
  }

  /** Drops all cached resolution and `package.json` records. */
  clearCaches(): void {
    this.resolutionCache.clear();
    this.pkgJsonCache.clear();
    this.scopeCache.clear();
  }

  private resolveUncached(
    specifier: string,
    parentPath: string,
    parentDir: string,
    mode: ResolutionMode,
  ): ResolvedModule {
    // 3. `#imports` via nearest `package.json`.
    if (specifier.startsWith('#')) {
      return this.resolvePackageImports(specifier, parentPath, parentDir, mode);
    }

    // 4. Relative, absolute, or `file://` URL.
    if (
      specifier.startsWith('./') ||
      specifier.startsWith('../') ||
      specifier === '.' ||
      specifier === '..' ||
      specifier.startsWith('/') ||
      specifier.startsWith('file://')
    ) {
      const rawPath = specifier.startsWith('file://') ? fileUrlToPosixPath(specifier) : normSlashes(specifier);
      const absCandidate = posix.resolve(parentDir, rawPath);
      const found = this.probePath(absCandidate, rawPath.endsWith('/'), mode);
      if (!found) throw moduleNotFoundError(specifier, parentPath, mode);
      return this.finalizeFile(found);
    }

    // 5. Bare specifier (`pkg` or `@scope/pkg/sub`).
    const parsed = splitBareSpecifier(normSlashes(specifier));
    if (!parsed) throw moduleNotFoundError(specifier, parentPath, mode);
    const { pkgName, subpath } = parsed;

    // 5b. Self-reference: nearest `package.json` has matching `name` and an `exports` field.
    const scope = this.findNearestPackageScope(parentDir);
    if (
      scope &&
      scope.json.name === pkgName &&
      Object.prototype.hasOwnProperty.call(scope.json, 'exports') &&
      scope.json.exports !== undefined
    ) {
      const target = this.resolvePackageExports(scope.dir, scope.pkgJsonPath, scope.json, subpath, mode, parentPath, specifier);
      return this.finalizeFile(target);
    }

    // 5c. Walk `node_modules` from `parentDir` up to `/`; first existing directory wins.
    for (const nmDir of nodeModulePaths(parentDir)) {
      const pkgDir = posix.join(nmDir, pkgName);
      if (this.kindOf(pkgDir) !== 'dir') continue;

      const pkgJsonPath = posix.join(pkgDir, 'package.json');
      const pkg = this.readPkgJson(pkgJsonPath);

      // Step 2: Package polyfill overrides apply ONLY after finding the real package in `node_modules`.
      if (this.packagePolyfills.has(specifier) || (subpath === '.' && this.packagePolyfills.has(pkgName))) {
        const realDir = this.preserveSymlinks ? pkgDir : this.safeRealpath(pkgDir);
        const version = typeof pkg?.version === 'string' ? pkg.version : '0.0.0';
        return {
          id: `polyfill:${specifier}`,
          format: 'builtin',
          polyfill: { name: specifier, packageDir: realDir, version },
        };
      }
      if (pkgName.startsWith('@rolldown/binding-') && this.packagePolyfills.has('rolldown')) {
        const realDir = this.preserveSymlinks ? pkgDir : this.safeRealpath(pkgDir);
        const version = typeof pkg?.version === 'string' ? pkg.version : '0.0.0';
        return {
          id: 'polyfill:@rolldown/binding',
          format: 'builtin',
          polyfill: { name: specifier, packageDir: realDir, version },
        };
      }

      if (pkg && Object.prototype.hasOwnProperty.call(pkg, 'exports') && pkg.exports !== undefined) {
        const target = this.resolvePackageExports(pkgDir, pkgJsonPath, pkg, subpath, mode, parentPath, specifier);
        return this.finalizeFile(target);
      }

      if (subpath === '.') {
        const found = this.resolveLegacyRoot(pkgDir, pkg);
        if (found) return this.finalizeFile(found);
        throw moduleNotFoundError(specifier, parentPath, mode);
      }

      const subCandidate = posix.resolve(pkgDir, subpath);
      const found = this.probePath(subCandidate, subpath.endsWith('/'), mode);
      if (found) return this.finalizeFile(found);
      throw moduleNotFoundError(specifier, parentPath, mode);
    }

    throw moduleNotFoundError(specifier, parentPath, mode);
  }

  private resolvePackageImports(
    specifier: string,
    parentPath: string,
    parentDir: string,
    mode: ResolutionMode,
  ): ResolvedModule {
    const scope = this.findNearestPackageScope(parentDir);
    if (!scope || typeof scope.json.imports !== 'object' || scope.json.imports === null) {
      if (mode === 'import') {
        throw importNotDefinedError(specifier, scope?.pkgJsonPath ?? posix.join(parentDir, 'package.json'), parentPath);
      }
      throw moduleNotFoundError(specifier, parentPath, mode);
    }

    let candidates: string[] | void;
    try {
      candidates = resolveImports(scope.json as Package, specifier, {
        require: mode === 'require',
        browser: false,
        conditions: ['module-sync', ...this.userConditions],
      });
    } catch {
      throw importNotDefinedError(specifier, scope.pkgJsonPath, parentPath);
    }
    if (!candidates || candidates.length === 0) {
      throw importNotDefinedError(specifier, scope.pkgJsonPath, parentPath);
    }

    for (const rawTarget of candidates) {
      const target = normSlashes(rawTarget);
      if (target.startsWith('./')) {
        if (!isValidExportTarget(target)) continue;
        const resolved = posix.resolve(scope.dir, target);
        if (this.kindOf(resolved) === 'file') return this.finalizeFile(resolved);
        throw moduleNotFoundError(specifier, parentPath, mode);
      }
      if (!target.startsWith('/') && !target.startsWith('../') && !target.startsWith('#')) {
        return this.resolve(target, scope.pkgJsonPath, mode);
      }
    }
    throw importNotDefinedError(specifier, scope.pkgJsonPath, parentPath);
  }

  private resolvePackageExports(
    pkgDir: string,
    pkgJsonPath: string,
    pkg: Record<string, unknown>,
    subpath: string,
    mode: ResolutionMode,
    parentPath: string,
    specifier: string,
  ): string {
    if (pkg.exports === null) {
      throw nodeCodedError('ERR_PACKAGE_PATH_NOT_EXPORTED', { subpath, packageJson: pkgJsonPath });
    }
    const pkgWithName = { name: typeof pkg.name === 'string' ? pkg.name : '__pkg__', ...pkg } as Package;
    let candidates: string[] | void;
    try {
      candidates = resolveExports(pkgWithName, subpath, {
        require: mode === 'require',
        browser: false,
        conditions: ['module-sync', ...this.userConditions],
      });
    } catch {
      throw nodeCodedError('ERR_PACKAGE_PATH_NOT_EXPORTED', { subpath, packageJson: pkgJsonPath });
    }
    if (!candidates || candidates.length === 0) {
      throw nodeCodedError('ERR_PACKAGE_PATH_NOT_EXPORTED', { subpath, packageJson: pkgJsonPath });
    }

    for (const rawTarget of candidates) {
      const target = normSlashes(rawTarget);
      if (!isValidExportTarget(target)) continue;
      const full = posix.resolve(pkgDir, target);
      if (this.kindOf(full) === 'file') return full;
      throw moduleNotFoundError(specifier, parentPath, mode);
    }
    throw nodeCodedError('ERR_PACKAGE_PATH_NOT_EXPORTED', { subpath, packageJson: pkgJsonPath });
  }

  private resolveLegacyRoot(pkgDir: string, pkg: Record<string, unknown> | null): string | null {
    if (typeof pkg?.main === 'string' && pkg.main.trim().length > 0) {
      const mainCandidate = posix.resolve(pkgDir, normSlashes(pkg.main));
      const hit = this.probeFileOrIndex(mainCandidate);
      if (hit) return hit;
    }
    return this.probeExtensions(posix.join(pkgDir, 'index'));
  }

  private probePath(absPath: string, trailingSlash: boolean, mode: ResolutionMode): string | null {
    if (!trailingSlash) {
      if (this.kindOf(absPath) === 'file') return absPath;
      const extHit = this.probeExtensions(absPath);
      if (extHit) {
        if (mode === 'import') this.log?.debug('esm extension probe matched', { from: absPath, to: extHit });
        return extHit;
      }
    }
    if (this.kindOf(absPath) === 'dir') {
      if (mode === 'require') {
        const pkg = this.readPkgJson(posix.join(absPath, 'package.json'));
        if (typeof pkg?.main === 'string' && pkg.main.trim().length > 0) {
          const mainHit = this.probeFileOrIndex(posix.resolve(absPath, normSlashes(pkg.main)));
          if (mainHit) return mainHit;
        }
      }
      return this.probeExtensions(posix.join(absPath, 'index'));
    }
    return null;
  }

  private probeFileOrIndex(candidate: string): string | null {
    if (this.kindOf(candidate) === 'file') return candidate;
    const ext = this.probeExtensions(candidate);
    if (ext) return ext;
    if (this.kindOf(candidate) === 'dir') return this.probeExtensions(posix.join(candidate, 'index'));
    return null;
  }

  private probeExtensions(base: string): string | null {
    for (const ext of PROBE_EXTENSIONS) {
      const candidate = `${base}${ext}`;
      if (this.kindOf(candidate) === 'file') return candidate;
    }
    return null;
  }

  private finalizeFile(foundPath: string): ResolvedModule {
    const id = this.preserveSymlinks ? foundPath : this.safeRealpath(foundPath);
    return { id, format: this.detectFormat(id) };
  }

  /** Determines a file's {@link ModuleFormat} from extension and nearest `package.json#type` (09 §3.1 step 7). */
  detectFormat(filePath: string): ModuleFormat {
    const ext = posix.extname(filePath);
    if (ext === '.mjs' || ext === '.mts') return 'esm';
    if (ext === '.cjs' || ext === '.cts') return 'cjs';
    if (ext === '.json') return 'json';
    if (ext === '.node') return 'addon';
    if (ext === '.wasm') return 'wasm';
    const scope = this.findNearestPackageScope(posix.dirname(filePath));
    return scope?.json.type === 'module' ? 'esm' : 'cjs';
  }

  private findNearestPackageScope(startDir: string): PackageScope | null {
    const hit = this.scopeCache.get(startDir);
    if (hit !== undefined) return hit;

    const visited: string[] = [];
    let dir = startDir;
    let found: PackageScope | null = null;
    for (;;) {
      const cached = this.scopeCache.get(dir);
      if (cached !== undefined) {
        found = cached;
        break;
      }
      visited.push(dir);
      const pkgJsonPath = posix.join(dir, 'package.json');
      const json = this.readPkgJson(pkgJsonPath);
      if (json !== null) {
        found = { dir, pkgJsonPath, json };
        break;
      }
      if (dir === '/' || posix.basename(dir) === 'node_modules') break;
      const parent = posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    for (const d of visited) this.scopeCache.set(d, found);
    return found;
  }

  private readPkgJson(pkgJsonPath: string): Record<string, unknown> | null {
    const cached = this.pkgJsonCache.get(pkgJsonPath);
    if (cached !== undefined) return cached;
    if (this.kindOf(pkgJsonPath) !== 'file') {
      this.pkgJsonCache.set(pkgJsonPath, null);
      return null;
    }
    try {
      const text = utf8Decode(this.fs.readFile(pkgJsonPath));
      const parsed = JSON.parse(text) as unknown;
      const obj = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
      this.pkgJsonCache.set(pkgJsonPath, obj);
      return obj;
    } catch {
      this.pkgJsonCache.set(pkgJsonPath, null);
      return null;
    }
  }

  private parentDirectory(parentPath: string): string {
    const abs = posix.resolve('/project', parentPath);
    return this.kindOf(abs) === 'dir' ? abs : posix.dirname(abs);
  }

  private kindOf(path: string): 'file' | 'dir' | 'other' | null {
    try {
      const k = this.fs.stat(path).kind;
      return k === 'file' ? 'file' : k === 'dir' ? 'dir' : 'other';
    } catch {
      return null;
    }
  }

  private safeRealpath(path: string): string {
    try {
      return this.fs.realpath(path);
    } catch {
      return path;
    }
  }
}
