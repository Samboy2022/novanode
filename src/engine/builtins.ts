/**
 * Built-in module registry for `require('node:x')` / `import 'node:x'` (09 §3.1 step 1, 10 §2).
 *
 * Phase 5 registers the modules the script engine itself needs (`module`, `process`, `path`,
 * `url`, `timers`, `timers/promises`, `buffer`). Phase 6 registers the full polyfills through
 * {@link BuiltinRegistry.register}. Every other valid builtin throws `ERR_NOT_SUPPORTED` loudly
 * until its polyfill lands (CLAUDE.md golden rule 6).
 */
import { novaError } from '../shared/errors';
import { createPosixPath } from '../shared/path';
import { BARE_BUILTINS, PREFIXED_ONLY_BUILTINS } from './resolver-constants';

/** Builds a builtin's exports on first use. */
export type BuiltinFactory = (registry: BuiltinRegistry) => unknown;

/** Registry of builtin factories with per-process caching. */
export class BuiltinRegistry {
  private readonly factories = new Map<string, BuiltinFactory>();
  private readonly cache = new Map<string, unknown>();
  private readonly namespaces = new Map<string, Record<string, unknown>>();

  /** Registers (or replaces) `name` (without the `node:` prefix). */
  register(name: string, factory: BuiltinFactory): this {
    this.factories.set(name, factory);
    this.cache.delete(name);
    this.namespaces.delete(name);
    return this;
  }

  /** True when `name` has an implementation. */
  has(name: string): boolean {
    return this.factories.has(name);
  }

  /** `require('node:name')`. */
  load(name: string): unknown {
    const bare = name.startsWith('node:') ? name.slice(5) : name;
    if (this.cache.has(bare)) return this.cache.get(bare);
    const factory = this.factories.get(bare);
    if (!factory) {
      throw novaError('ERR_NOT_SUPPORTED', { api: `node:${bare} in this build` }, { details: { module: bare } });
    }
    const exports = factory(this);
    this.cache.set(bare, exports);
    return exports;
  }

  /** ESM view: `{ default: exports, …ownKeys }` (live getters). */
  namespace(name: string): Record<string, unknown> {
    const bare = name.startsWith('node:') ? name.slice(5) : name;
    const hit = this.namespaces.get(bare);
    if (hit) return hit;
    const exports = this.load(bare);
    const ns = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module' });
    Object.defineProperty(ns, 'default', { value: exports, enumerable: true });
    if (exports !== null && (typeof exports === 'object' || typeof exports === 'function')) {
      for (const key of Object.keys(exports)) {
        if (key === 'default') continue;
        Object.defineProperty(ns, key, { get: () => (exports as Record<string, unknown>)[key], enumerable: true });
      }
    }
    this.namespaces.set(bare, ns);
    return ns;
  }
}

/** All builtin names Node 22 accepts (bare and prefix-only), sorted like `module.builtinModules`. */
export function builtinModuleNames(): string[] {
  return [...BARE_BUILTINS].sort();
}

/** True for `fs`, `node:fs`, `node:test`, … (`module.isBuiltin`). */
export function isBuiltinName(name: string): boolean {
  if (name.startsWith('node:')) {
    const bare = name.slice(5);
    return BARE_BUILTINS.has(bare) || PREFIXED_ONLY_BUILTINS.has(bare);
  }
  return BARE_BUILTINS.has(name);
}

/** What the Phase 5 builtins need from the running process. */
export interface CoreBuiltinHost {
  process: unknown;
  cwd: () => string;
  global: Record<string, unknown>;
  buffer: unknown;
}

function fileURLToPath(url: string | URL): string {
  const u = typeof url === 'string' ? new URL(url) : url;
  if (u.protocol !== 'file:') {
    const err = new TypeError('The URL must be of scheme file') as TypeError & { code: string };
    err.code = 'ERR_INVALID_URL_SCHEME';
    throw err;
  }
  return decodeURIComponent(u.pathname);
}

function pathToFileURL(path: string, cwd: () => string): URL {
  const abs = createPosixPath(cwd).resolve(path);
  const url = new URL('file://');
  url.pathname = abs.split('/').map(encodeURIComponent).join('/') + (path.endsWith('/') && abs !== '/' ? '/' : '');
  return url;
}

/** Registers the Phase 5 builtins (the `module` builtin is registered by the engine). */
export function registerCoreBuiltins(registry: BuiltinRegistry, host: CoreBuiltinHost): BuiltinRegistry {
  const path = () => {
    const p = createPosixPath(host.cwd) as unknown as Record<string, unknown>;
    p.posix = p;
    return p;
  };
  const g = host.global;
  const timers = () => ({
    setTimeout: g.setTimeout,
    setInterval: g.setInterval,
    setImmediate: g.setImmediate,
    clearTimeout: g.clearTimeout,
    clearInterval: g.clearInterval,
    clearImmediate: g.clearImmediate,
  });
  return registry
    .register('process', () => host.process)
    .register('path', path)
    .register('path/posix', path)
    .register('buffer', () => ({ Buffer: host.buffer }))
    .register('url', () => ({
      URL,
      URLSearchParams,
      fileURLToPath,
      pathToFileURL: (p: string) => pathToFileURL(p, host.cwd),
    }))
    .register('timers', timers)
    .register('timers/promises', () => {
      const t = timers() as Record<string, (...a: unknown[]) => unknown>;
      return {
        setTimeout: (ms?: number, value?: unknown) => new Promise((resolve) => t.setTimeout!(() => resolve(value), ms)),
        setImmediate: (value?: unknown) => new Promise((resolve) => t.setImmediate!(() => resolve(value))),
      };
    });
}
