/**
 * Shared types, constant tables and small helpers for `ModuleResolver` (09 §3, S5.1).
 */
import { nodeCodedError } from '../shared/errors';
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

/** True when an `exports` target is a valid `./`-relative path without `..`/`node_modules` segments. */
export function isValidExportTarget(target: string): boolean {
  if (!target.startsWith('./') || target.length <= 2) return false;
  const segments = target.slice(2).split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg.toLowerCase() === 'node_modules') return false;
  }
  return true;
}

/** Splits `pkg/sub` or `@scope/pkg/sub` into package name and `./sub` subpath. */
export function splitBareSpecifier(specifier: string): { pkgName: string; subpath: string } | null {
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

/** Node's `MODULE_NOT_FOUND` / `ERR_MODULE_NOT_FOUND` error. */
export function moduleNotFoundError(specifier: string, parentPath: string, mode: ResolutionMode): Error & { code: string } {
  const code = mode === 'import' ? 'ERR_MODULE_NOT_FOUND' : 'MODULE_NOT_FOUND';
  const msg =
    mode === 'import'
      ? `Cannot find module '${specifier}' imported from ${parentPath}`
      : `Cannot find module '${specifier}'`;
  const err = new Error(msg) as Error & { code: string };
  err.code = code;
  return err;
}

/** Node's `ERR_PACKAGE_IMPORT_NOT_DEFINED` error. */
export function importNotDefinedError(specifier: string, pkgJsonPath: string, parentPath: string): TypeError & { code: string } {
  const err = new TypeError(
    `Package import specifier "${specifier}" is not defined in package ${pkgJsonPath} imported from ${parentPath}`,
  ) as TypeError & { code: string };
  err.code = 'ERR_PACKAGE_IMPORT_NOT_DEFINED';
  return err;
}
