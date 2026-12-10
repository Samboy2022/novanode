/**
 * `ScriptEngine` (09, S5.2–S5.3): one module system for CommonJS and ESM inside a Process Worker.
 *
 * Modules are read from `WorkerVFS`, run through the transform pipeline and compiled with an
 * indirect `eval` of a wrapper whose header sits on line 1, so stack line numbers match the file:
 *
 * ```
 * (function (window, document, self, …) { return function (exports, require, module, …) {<code>
 * }})
 * //# sourceURL=/project/a.js            (ESM: file:///project/a.mjs, like Node)
 * ```
 *
 * The outer function shadows browser-only globals (10 §8) without clashing with guest
 * declarations such as `const self = this`.
 */
import { novaError, nodeCodedError } from '../shared/errors';
import { addonPackageName, nativeAddonError } from '../polyfills/node/unsupported';
import type { Logger } from '../shared/logger';
import { posix } from '../shared/path';
import { utf8Decode } from '../shared/encoding';
import { BuiltinRegistry, builtinModuleNames, isBuiltinName } from './builtins';
import { EsmLinker, type Compiled } from './esm-linker';
import { DEFAULT_JSX, jsxOptionsFromTsconfig, type JsxOptions } from './jsx';
import { ModuleRecord, toFileUrl, type RequireFunction } from './module-record';
import { ModuleResolver, nodeModulePaths, type ResolverFs } from './resolver';
import { compileSource, type TsFallback } from './source-pipeline';
import type { TransformCache } from './transform-cache';

/** Filesystem the engine reads (WorkerVFS / MemoryVolume both satisfy it). */
export interface EngineFs extends ResolverFs {
  stat(path: string): { kind: 'file' | 'dir' | 'symlink' | 'chardev'; mtimeMs?: number };
}

/** Options for {@link ScriptEngine}. */
export interface ScriptEngineOptions {
  fs: EngineFs;
  /** Current working directory (for `-e`, `createRequire`, `require.resolve.paths`). */
  cwd: () => string;
  /** `$HOME`, for `require.resolve.paths` global folders. */
  home?: string;
  builtins?: BuiltinRegistry;
  cache?: TransformCache;
  tsFallback?: TsFallback;
  conditions?: readonly string[];
  preserveSymlinks?: boolean;
  logger?: Logger;
}

const SHADOWED = 'window, document, self, importScripts, location, postMessage, onmessage, close, indexedDB, caches';
const CJS_PARAMS = 'exports, require, module, __filename, __dirname, __dynamicImport';
const ESM_PARAMS = '__import, __export, __exportStar, __dynamicImport, __importMeta';

// Captured at load: guest code may replace `globalThis.eval`.
const indirectEval: (src: string) => unknown = globalThis.eval;

export { toFileUrl };

/** Script engine for one process. */
export class ScriptEngine {
  readonly registry = new Map<string, ModuleRecord>();
  readonly resolver: ModuleResolver;
  readonly builtins: BuiltinRegistry;
  readonly cache: TransformCache | undefined;
  readonly requireCache: Record<string, ModuleRecord>;
  mainModule: ModuleRecord | undefined;
  /** Characters before column 0 of line 1, per `sourceURL` (stack column correction). */
  readonly line1Offsets = new Map<string, number>();
  /** Sources that are not on disk (`[eval]`), for code frames. */
  readonly virtualSources = new Map<string, string>();
  /** Modules evaluated, most recent last (crash reports, 08 §8). */
  readonly recentModules: string[] = [];

  private readonly linker: EsmLinker;
  private readonly stash = new WeakMap<ModuleRecord, Compiled>();
  private readonly tsconfigJsx = new Map<string, JsxOptions>();
  private readonly log: Logger | undefined;

  constructor(readonly opts: ScriptEngineOptions) {
    this.log = opts.logger?.child('engine');
    this.resolver = new ModuleResolver({
      fs: opts.fs,
      logger: opts.logger,
      conditions: opts.conditions,
      preserveSymlinks: opts.preserveSymlinks,
    });
    this.builtins = opts.builtins ?? new BuiltinRegistry();
    this.cache = opts.cache;
    this.requireCache = this.makeCacheView();
    this.builtins.register('module', () => this.moduleBuiltin());
    this.linker = new EsmLinker(this);
  }

  // ── compilation ──────────────────────────────────────────────────────────────────────────
  /** Reads, transforms and compiles `record` (or `sourceText` for virtual modules). */
  compile(record: ModuleRecord, sourceText?: string): Compiled {
    const stashed = this.stash.get(record);
    if (stashed) {
      this.stash.delete(record);
      return stashed;
    }
    const text = sourceText ?? utf8Decode(this.opts.fs.readFile(record.filename));
    if (sourceText !== undefined) this.virtualSources.set(record.filename, sourceText);
    let mtimeMs = 0;
    if (sourceText === undefined) {
      try {
        mtimeMs = this.opts.fs.stat(record.filename).mtimeMs ?? 0;
      } catch {
        mtimeMs = 0;
      }
    }
    const requested = record.format === 'esm' ? 'esm' : 'cjs';
    const compiled = compileSource(record.filename, text, mtimeMs, requested, {
      cache: this.cache,
      tsFallback: this.opts.tsFallback,
      jsxFor: (f) => this.jsxOptionsFor(f),
      logger: this.log,
    });
    const esm = compiled.format === 'esm';
    const url = esm ? toFileUrl(record.filename) : record.filename;
    const inner = esm ? `${compiled.hasTLA ? 'async ' : ''}function* (${ESM_PARAMS}) {` : `function (${CJS_PARAMS}) {`;
    const header = `(function (${SHADOWED}) { return ${inner}`;
    this.line1Offsets.set(url, header.length + compiled.bodyOffset);
    const outer = indirectEval(`${header}${compiled.code}\n}})\n//# sourceURL=${url}`) as () => (...args: unknown[]) => unknown;
    const fn = outer();
    // V8 names anonymous functions from eval "eval"; Node shows `Object.<anonymous>` (09 §7).
    Object.defineProperty(fn, 'name', { value: esm ? '<anonymous>' : 'Object.<anonymous>' });
    return { fn, compiled };
  }

  /**
   * Settles the real format of a record the resolver classified as CommonJS: a file with module
   * syntax runs as ESM (09 §4.1). The compile result is kept for the next {@link compile}.
   */
  settleFormat(record: ModuleRecord): ModuleRecord['format'] {
    if (record.format !== 'cjs' || record.status !== 'unlinked' || this.stash.has(record)) return record.format;
    const c = this.compile(record);
    this.stash.set(record, c);
    if (c.compiled.format === 'esm') record.format = 'esm';
    return record.format;
  }

  private jsxOptionsFor(filename: string): JsxOptions {
    let dir = posix.dirname(filename);
    const visited: string[] = [];
    let found: JsxOptions = DEFAULT_JSX;
    for (;;) {
      const hit = this.tsconfigJsx.get(dir);
      if (hit) {
        found = hit;
        break;
      }
      visited.push(dir);
      const cfgPath = posix.join(dir, 'tsconfig.json');
      try {
        if (this.opts.fs.stat(cfgPath).kind === 'file') {
          const raw = utf8Decode(this.opts.fs.readFile(cfgPath))
            .replace(/\/\*[\s\S]*?\*\/|(^|[^:"'])\/\/.*$/gm, '$1')
            .replace(/,(\s*[}\]])/g, '$1');
          const cfg = JSON.parse(raw) as { compilerOptions?: Record<string, unknown> };
          found = jsxOptionsFromTsconfig(cfg.compilerOptions);
          break;
        }
      } catch {
        // unreadable tsconfig: defaults
      }
      if (dir === '/' || posix.basename(dir) === 'node_modules') break;
      dir = posix.dirname(dir);
    }
    for (const d of visited) this.tsconfigJsx.set(d, found);
    return found;
  }

  // ── CommonJS ─────────────────────────────────────────────────────────────────────────────
  /** `require(request)` from `parent` (09 §3, FR-5.2). */
  requireFrom(parent: ModuleRecord, request: string): unknown {
    if (typeof request !== 'string') {
      const err = new TypeError(`The "id" argument must be of type string. Received ${request === null ? 'null' : typeof request}`) as TypeError & { code: string };
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    if (request === '') {
      throw nodeCodedError('ERR_INVALID_ARG_VALUE', { name: 'id', reason: 'must be a non-empty string', received: "''" });
    }
    const res = this.resolver.resolve(request, parent.filename, 'require');
    if (res.format === 'builtin') return this.builtins.load(res.id);
    const existing = this.registry.get(res.id);
    if (existing) {
      if (!parent.children.includes(existing)) parent.children.push(existing);
      return existing.format === 'esm' ? this.linker.requireEsm(existing) : existing.exports;
    }
    const record = new ModuleRecord(res.id, res.format, parent);
    parent.children.push(record);
    return this.loadRecord(record);
  }

  /** Loads a new record by format (registers it first, so cycles see partial exports). */
  loadRecord(record: ModuleRecord): unknown {
    this.registry.set(record.filename, record);
    switch (record.format) {
      case 'json':
        return this.loadJson(record);
      case 'esm':
        return this.linker.requireEsm(record);
      case 'addon':
        this.registry.delete(record.filename);
        throw nativeAddonError(record.filename, addonPackageName(record.filename));
      case 'wasm':
        this.registry.delete(record.filename);
        throw novaError('ERR_NOT_SUPPORTED', { api: `Loading WebAssembly modules (${record.filename})` });
      default:
        return this.loadCjs(record);
    }
  }

  private loadJson(record: ModuleRecord): unknown {
    const text = utf8Decode(this.opts.fs.readFile(record.filename));
    try {
      record.exports = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch (err) {
      this.registry.delete(record.filename);
      // Node prefixes the path; a new error so `stack` carries the new message in every engine.
      throw new SyntaxError(`${record.filename}: ${(err as Error).message}`);
    }
    record.loaded = true;
    record.status = 'evaluated';
    return record.exports;
  }

  /** Evaluates a CommonJS record (or hands it to the ESM linker if it turns out to be ESM). */
  loadCjs(record: ModuleRecord, sourceText?: string): unknown {
    record.status = 'evaluating';
    let compiled;
    try {
      compiled = this.compile(record, sourceText);
    } catch (err) {
      this.forget(record);
      throw err;
    }
    if (compiled.compiled.format === 'esm') {
      record.format = 'esm';
      record.status = 'unlinked';
      return this.linker.requireEsm(record, compiled);
    }
    record.require = this.makeRequire(record);
    this.noteModule(record.filename);
    try {
      compiled.fn.call(
        record.exports,
        record.exports,
        record.require,
        record,
        record.filename,
        record.path,
        (spec: unknown, options?: unknown) => this.dynamicImport(spec, record.filename, options),
      );
    } catch (err) {
      this.forget(record);
      throw err;
    }
    record.loaded = true;
    record.status = 'evaluated';
    return record.exports;
  }

  private forget(record: ModuleRecord): void {
    record.status = 'errored';
    this.registry.delete(record.filename);
    const siblings = record.parent?.children;
    const i = siblings?.indexOf(record) ?? -1;
    if (siblings && i !== -1) siblings.splice(i, 1);
  }

  /** @internal */
  noteModule(filename: string): void {
    this.recentModules.push(filename);
    if (this.recentModules.length > 20) this.recentModules.shift();
  }

  /** Builds `require` for `record` (FR-5.2: `resolve`, `resolve.paths`, `cache`, `main`). */
  makeRequire(record: ModuleRecord): RequireFunction {
    const require = ((id: string) => this.requireFrom(record, id)) as RequireFunction;
    const resolve = ((request: string, options?: { paths?: string[] }) => {
      if (isBuiltinName(request)) return request;
      if (options?.paths) {
        let lastErr: unknown;
        for (const p of options.paths) {
          try {
            return this.resolver.resolve(request, posix.resolve(this.opts.cwd(), p), 'require').id;
          } catch (err) {
            lastErr = err;
          }
        }
        throw lastErr;
      }
      return this.resolver.resolve(request, record.filename, 'require').id;
    }) as RequireFunction['resolve'];
    resolve.paths = (request: string) => {
      if (isBuiltinName(request)) return null;
      if (request.startsWith('./') || request.startsWith('../') || request.startsWith('/') || request === '.' || request === '..') {
        return [record.path];
      }
      return [...nodeModulePaths(record.path), ...this.globalPaths()];
    };
    require.resolve = resolve;
    require.cache = this.requireCache;
    require.extensions = { '.js': () => {}, '.json': () => {}, '.node': () => {} };
    Object.defineProperty(require, 'main', { get: () => this.mainModule, enumerable: true });
    return require;
  }

  private globalPaths(): string[] {
    const home = this.opts.home ?? '/home/user';
    return [`${home}/.node_modules`, `${home}/.node_libraries`, '/usr/local/lib/node'];
  }

  /**
   * `module.findPackageJSON` (Node 22): walk from a file URL or absolute path to the nearest
   * `package.json`. A bare specifier is resolved against `base` or the process cwd.
   */
  private findPackageJSON(specifier?: string, base?: string | URL): string | undefined {
    const asPath = (value: string): string => (value.startsWith('file:') ? decodeURIComponent(new URL(value).pathname) : value);
    let start: string;
    if (typeof specifier === 'string' && (specifier.startsWith('/') || specifier.startsWith('file:'))) start = asPath(specifier);
    else if (typeof base === 'string') start = asPath(base);
    else if (base instanceof URL) start = decodeURIComponent(base.pathname);
    else if (typeof specifier === 'string') start = posix.resolve(this.opts.cwd(), specifier);
    else start = this.opts.cwd();

    let dir = start;
    try {
      if (this.opts.fs.stat(dir).kind !== 'dir') dir = posix.dirname(dir);
    } catch {
      dir = posix.dirname(dir);
    }
    for (let hop = 0; hop < 48; hop++) {
      const candidate = dir === '/' ? '/package.json' : `${dir}/package.json`;
      try {
        if (this.opts.fs.stat(candidate).kind === 'file') return candidate;
      } catch {
        // keep walking
      }
      if (dir === '/') return undefined;
      dir = posix.dirname(dir);
    }
    return undefined;
  }

  /** `module.createRequire(filename)`. */
  createRequire(filename: string | URL): RequireFunction {
    const path = typeof filename === 'string' ? (filename.startsWith('file:') ? decodeURIComponent(new URL(filename).pathname) : filename) : decodeURIComponent(filename.pathname);
    if (!path.startsWith('/')) {
      throw nodeCodedError('ERR_INVALID_ARG_VALUE', { name: 'filename', reason: 'must be a file URL object, file URL string, or absolute path string', received: `'${path}'` });
    }
    return this.makeRequire(new ModuleRecord(path, 'cjs'));
  }

  private makeCacheView(): Record<string, ModuleRecord> {
    const reg = this.registry;
    return new Proxy(Object.create(null) as Record<string, ModuleRecord>, {
      get: (_t, k) => (typeof k === 'string' ? reg.get(k) : undefined),
      set: (_t, k, v) => {
        if (typeof k === 'string') reg.set(k, v as ModuleRecord);
        return true;
      },
      deleteProperty: (_t, k) => (typeof k === 'string' ? (reg.delete(k), true) : true),
      has: (_t, k) => typeof k === 'string' && reg.has(k),
      ownKeys: () => [...reg.keys()],
      getOwnPropertyDescriptor: (_t, k) =>
        typeof k === 'string' && reg.has(k) ? { value: reg.get(k), enumerable: true, configurable: true, writable: true } : undefined,
    });
  }

  private moduleBuiltin(): unknown {
    function Module(this: Record<string, unknown>, id = '', parent?: unknown) {
      this.id = id;
      this.exports = {};
      this.parent = parent;
      this.children = [];
      this.loaded = false;
    }
    Object.assign(Module, {
      Module,
      builtinModules: builtinModuleNames(),
      isBuiltin: isBuiltinName,
      createRequire: (f: string | URL) => this.createRequire(f),
      _cache: this.requireCache,
      _extensions: { '.js': () => {}, '.json': () => {}, '.node': () => {} },
      _nodeModulePaths: nodeModulePaths,
      _resolveFilename: (request: string, parent?: { filename?: string }) =>
        isBuiltinName(request) ? request : this.resolver.resolve(request, parent?.filename ?? `${this.opts.cwd()}/[eval]`, 'require').id,
      globalPaths: this.globalPaths(),
      syncBuiltinESMExports: () => {},
      findSourceMap: () => undefined,
      wrap: (script: string) => `(function (exports, require, module, __filename, __dirname) { ${script}\n});`,
      // 10 §2: `module.register` is a no-op plus a warning. Loaders cannot hook the browser loader.
      register: () => {
        this.log?.warn('module.register() is a no-op in the browser', { api: 'module.register' });
      },
      findPackageJSON: (specifier?: string, base?: string | URL) => this.findPackageJSON(specifier, base),
    });
    return Module;
  }

  // ── ESM entry points ─────────────────────────────────────────────────────────────────────
  /** `import(specifier)` from `parentFilename`. */
  dynamicImport(specifier: unknown, parentFilename: string, _options?: unknown): Promise<Record<string, unknown>> {
    return this.linker.dynamicImport(String(specifier), parentFilename);
  }

  /** Loads the transforms the last run of `entry` used (09 §4.6). Never throws. */
  async prefetchFor(entry: string): Promise<void> {
    if (!this.cache) return;
    try {
      await this.cache.prefetch(this.resolver.resolve(posix.resolve(this.opts.cwd(), entry), this.opts.cwd(), 'require').id);
    } catch {
      // unresolvable entry: runMain reports it
    }
  }

  /** Runs the program entry (`node file`): CommonJS synchronously, ESM via `loadModule`. */
  async runMain(entry: string): Promise<void> {
    const abs = posix.resolve(this.opts.cwd(), entry);
    const res = this.resolver.resolve(abs, this.opts.cwd(), 'require');
    if (res.format === 'builtin') throw nodeCodedError('ERR_UNKNOWN_BUILTIN_MODULE', { name: entry });
    const record = new ModuleRecord(res.id, res.format);
    this.mainModule = record;
    try {
      this.registry.set(record.filename, record);
      if (this.settleFormat(record) === 'esm') await this.linker.loadModule(record);
      else this.loadRecord(record);
    } finally {
      void this.cache?.saveManifest(res.id);
    }
  }

  /** Runs `-e` / `-p` code: CommonJS (completion value returned) or ESM (`--input-type=module` / detected). */
  async evalCode(code: string, inputType: 'commonjs' | 'module' | 'auto', global: Record<string, unknown>): Promise<unknown> {
    const cwd = this.opts.cwd();
    if (inputType !== 'commonjs') {
      const record = new ModuleRecord(`${cwd}/[eval1]`, 'esm');
      const compiled = inputType === 'module' ? undefined : compileSource(record.filename, code, 0, 'cjs', { logger: this.log });
      if (inputType === 'module' || compiled?.format === 'esm') {
        this.registry.set(record.filename, record);
        await this.linker.loadModule(record, code);
        return undefined;
      }
    }
    const record = new ModuleRecord(`${cwd}/[eval]`, 'cjs');
    this.virtualSources.set('[eval]', code);
    const require = this.makeRequire(record);
    Object.assign(global, {
      module: record,
      require,
      exports: record.exports,
      __filename: '[eval]',
      __dirname: '.',
      __dynamicImport: (s: unknown) => this.dynamicImport(s, record.filename),
    });
    const body = compileSource('[eval]', code, 0, 'cjs', { logger: this.log }, false).code;
    return indirectEval(`${body}\n//# sourceURL=[eval]`);
  }

  /** Text of a module for code frames (disk or virtual). */
  sourceOf(file: string): string | undefined {
    const path = file.startsWith('file://') ? decodeURIComponent(new URL(file).pathname) : file;
    const v = this.virtualSources.get(path) ?? this.virtualSources.get(file);
    if (v !== undefined) return v;
    try {
      return utf8Decode(this.opts.fs.readFile(path));
    } catch {
      return undefined;
    }
  }
}
