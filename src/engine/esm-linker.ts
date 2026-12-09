/**
 * ESM link and evaluation (09 §4.4, §5, S5.3).
 *
 * - **Link:** compile the module body (a generator), resolve and link static dependencies, then
 *   run the body to its first `yield`, which registers the export getters. Cyclic importers can
 *   therefore call hoisted functions and hit TDZ errors for uninitialised bindings, like Node.
 * - **Evaluate:** evaluate dependencies in order (CommonJS ones load synchronously), await the
 *   async ones (top-level await anywhere below), then resume the body.
 * - `require(esm)` works for graphs without top-level await, else `ERR_REQUIRE_ASYNC_MODULE`.
 */
import { nodeCodedError } from '../shared/errors';
import { detectCjsExports } from './cjs-lexer';
import type { BuiltinRegistry } from './builtins';
import { ModuleRecord, createNamespace, defineExport, exportStar, toFileUrl } from './module-record';
import type { ModuleResolver } from './resolver';
import type { CompiledSource } from './source-pipeline';

/** Output of `ScriptEngine.compile`. */
export interface Compiled {
  fn: (...args: unknown[]) => unknown;
  compiled: CompiledSource;
}

/** What the linker needs from `ScriptEngine`. */
export interface LinkerHost {
  readonly registry: Map<string, ModuleRecord>;
  readonly resolver: ModuleResolver;
  readonly builtins: BuiltinRegistry;
  compile(record: ModuleRecord, sourceText?: string): Compiled;
  loadRecord(record: ModuleRecord): unknown;
  loadCjs(record: ModuleRecord): unknown;
  settleFormat(record: ModuleRecord): ModuleRecord['format'];
  dynamicImport(specifier: unknown, parentFilename: string, options?: unknown): Promise<Record<string, unknown>>;
  noteModule(filename: string): void;
  sourceOf(file: string): string | undefined;
}

/** Links and evaluates ES modules for one `ScriptEngine`. */
export class EsmLinker {
  private readonly lexed = new WeakMap<ModuleRecord, Set<string>>();

  constructor(private readonly engine: LinkerHost) {}

  /** Links `record` (compiling it unless `pre` is given) and its static dependency graph. */
  link(record: ModuleRecord, pre?: Compiled, sourceText?: string): void {
    if (record.status !== 'unlinked') return;
    record.status = 'linking';
    if (!this.engine.registry.has(record.filename)) this.engine.registry.set(record.filename, record);
    const { fn, compiled } = pre ?? this.engine.compile(record, sourceText);
    record.isAsync = compiled.hasTLA;
    const ns = createNamespace();
    record.namespace = ns;
    try {
      for (const spec of compiled.imports) record.deps.set(spec, this.linkDependency(record, spec));
    } catch (err) {
      record.status = 'errored';
      record.error = err;
      throw err;
    }
    const body = fn(
      (spec: string) => this.namespaceOf(record.deps.get(spec)!),
      (name: string, get: () => unknown) => defineExport(ns, name, get),
      (from: Record<string, unknown>) => exportStar(ns, from),
      (spec: unknown, options?: unknown) => this.engine.dynamicImport(spec, record.filename, options),
      createImportMeta(this.engine.resolver, record.filename),
    ) as ModuleRecord['body'];
    record.body = body;
    const first = body!.next();
    if (first instanceof Promise) first.catch(() => {});
  }

  private linkDependency(parent: ModuleRecord, spec: string): ModuleRecord {
    const engine = this.engine;
    const res = engine.resolver.resolve(spec, parent.filename, 'import');
    if (res.format === 'builtin') {
      const rec = new ModuleRecord(res.id, 'builtin', parent);
      engine.builtins.namespace(res.id); // fail at link time for unavailable builtins
      return rec;
    }
    const existing = engine.registry.get(res.id);
    if (existing) {
      if (existing.format === 'esm') this.link(existing);
      return existing;
    }
    const rec = new ModuleRecord(res.id, res.format, parent);
    parent.children.push(rec);
    engine.registry.set(rec.filename, rec);
    if (engine.settleFormat(rec) === 'esm') this.link(rec);
    else if (rec.format !== 'cjs') engine.loadRecord(rec); // json (and loud errors for addon/wasm)
    return rec;
  }

  /** Evaluates a linked record; returns a promise only when the graph is asynchronous. */
  evaluate(record: ModuleRecord): Promise<void> | undefined {
    switch (record.status) {
      case 'evaluated':
        return undefined;
      case 'errored':
        throw record.error;
      case 'evaluating':
        return record.evaluationPromise;
      default:
        break;
    }
    record.status = 'evaluating';
    const pending: Promise<void>[] = [];
    try {
      for (const dep of record.deps.values()) {
        if (dep.format === 'esm') {
          const p = this.evaluate(dep);
          if (p) pending.push(p);
        } else if (dep.format === 'cjs' && dep.status === 'unlinked') {
          this.engine.loadCjs(dep);
        }
      }
    } catch (err) {
      this.fail(record, err);
      throw err;
    }
    const run = (): Promise<void> | undefined => {
      this.engine.noteModule(record.filename);
      const r = record.body!.next();
      if (r instanceof Promise) {
        return r.then(
          () => this.done(record),
          (err: unknown) => {
            this.fail(record, err);
            throw err;
          },
        );
      }
      this.done(record);
      return undefined;
    };
    if (pending.length === 0) {
      try {
        const p = run();
        if (p) record.evaluationPromise = p;
        return p;
      } catch (err) {
        this.fail(record, err);
        throw err;
      }
    }
    const p = Promise.all(pending).then(run);
    record.evaluationPromise = p.catch((err: unknown) => {
      this.fail(record, err);
      throw err;
    }) as Promise<void>;
    return record.evaluationPromise;
  }

  private done(record: ModuleRecord): void {
    record.status = 'evaluated';
    record.loaded = true;
  }

  private fail(record: ModuleRecord, err: unknown): void {
    record.status = 'errored';
    record.error = err;
  }

  private graphIsAsync(record: ModuleRecord, seen = new Set<ModuleRecord>()): boolean {
    if (seen.has(record) || record.status === 'evaluated') return false;
    seen.add(record);
    if (record.isAsync) return true;
    for (const dep of record.deps.values()) if (dep.format === 'esm' && this.graphIsAsync(dep, seen)) return true;
    return false;
  }

  /** `require()` of an ES module (Node 22.12 semantics, S5.3 AC4–AC5). */
  requireEsm(record: ModuleRecord, pre?: Compiled): unknown {
    this.link(record, pre);
    if (record.status === 'errored') throw record.error;
    if (this.graphIsAsync(record)) throw nodeCodedError('ERR_REQUIRE_ASYNC_MODULE');
    const p = this.evaluate(record);
    if (p) {
      p.catch(() => {});
      throw nodeCodedError('ERR_REQUIRE_ASYNC_MODULE');
    }
    const ns = record.namespace!;
    return 'module.exports' in ns ? ns['module.exports'] : ns;
  }

  /** Loads a program entry or `[eval1]` (09 §5 `loadModule`). */
  async loadModule(record: ModuleRecord, sourceText?: string): Promise<void> {
    this.link(record, undefined, sourceText);
    await this.evaluate(record);
  }

  /** `import(specifier)`. */
  async dynamicImport(specifier: string, parentFilename: string): Promise<Record<string, unknown>> {
    const engine = this.engine;
    const res = engine.resolver.resolve(specifier, parentFilename, 'import');
    if (res.format === 'builtin') return engine.builtins.namespace(res.id);
    let rec = engine.registry.get(res.id);
    if (!rec) {
      rec = new ModuleRecord(res.id, res.format);
      engine.registry.set(rec.filename, rec);
      if (rec.format !== 'esm' && rec.format !== 'cjs') engine.loadRecord(rec);
    }
    if (rec.format === 'cjs' && rec.status === 'unlinked' && engine.settleFormat(rec) === 'cjs') engine.loadCjs(rec);
    if (rec.format === 'esm') {
      this.link(rec);
      await this.evaluate(rec);
    }
    return this.namespaceOf(rec);
  }

  /** Namespace an importer sees for `dep`. */
  namespaceOf(dep: ModuleRecord): Record<string, unknown> {
    switch (dep.format) {
      case 'builtin':
        return this.engine.builtins.namespace(dep.id);
      case 'esm':
        return dep.namespace!;
      case 'json':
        if (!dep.cjsNamespace) {
          dep.cjsNamespace = createNamespace();
          Object.defineProperty(dep.cjsNamespace, 'default', { value: dep.exports, enumerable: true });
        }
        return dep.cjsNamespace;
      default:
        dep.cjsNamespace ??= this.cjsNamespace(dep);
        return dep.cjsNamespace;
    }
  }

  /** `{ default: module.exports, …named }` for CommonJS (lexer names ∪ actual keys, S5.3 AC6). */
  private cjsNamespace(rec: ModuleRecord): Record<string, unknown> {
    const names = (): Set<string> => {
      const out = new Set(this.lexNames(rec, new Set()));
      const ex = rec.exports;
      if (rec.loaded && ex !== null && (typeof ex === 'object' || typeof ex === 'function')) {
        for (const k of Object.keys(ex)) out.add(k);
      }
      out.delete('default');
      return out;
    };
    const read = (key: string): unknown => {
      if (key === 'default') return rec.exports;
      const ex = rec.exports as Record<string, unknown> | null | undefined;
      return ex !== null && ex !== undefined ? ex[key] : undefined;
    };
    return new Proxy(Object.create(null) as Record<string, unknown>, {
      get: (_t, k) => (k === Symbol.toStringTag ? 'Module' : typeof k === 'string' ? read(k) : undefined),
      has: (_t, k) => typeof k === 'string' && (k === 'default' || names().has(k)),
      ownKeys: () => ['default', ...names()],
      getOwnPropertyDescriptor: (_t, k) =>
        typeof k === 'string' && (k === 'default' || names().has(k)) ? { value: read(k), enumerable: true, configurable: true, writable: false } : undefined,
      set: () => false,
      defineProperty: () => false,
      deleteProperty: () => false,
    });
  }

  private lexNames(rec: ModuleRecord, seen: Set<ModuleRecord>): Set<string> {
    const cached = this.lexed.get(rec);
    if (cached) return cached;
    const out = new Set<string>();
    if (seen.has(rec) || rec.format !== 'cjs') return out;
    seen.add(rec);
    const source = this.engine.sourceOf(rec.filename);
    if (source !== undefined) {
      const found = detectCjsExports(source);
      for (const n of found.exports) out.add(n);
      for (const spec of found.reexports) {
        try {
          const res = this.engine.resolver.resolve(spec, rec.filename, 'require');
          if (res.format !== 'cjs') continue;
          const target = this.engine.registry.get(res.id) ?? new ModuleRecord(res.id, 'cjs');
          for (const n of this.lexNames(target, seen)) out.add(n);
        } catch {
          // unresolvable re-export: Node skips it too
        }
      }
    }
    this.lexed.set(rec, out);
    return out;
  }
}

/** `import.meta` for `filename` (09 §4.4: `url`, `filename`, `dirname`, `resolve()`). */
export function createImportMeta(resolver: ModuleResolver, filename: string): Record<string, unknown> {
  return {
    url: toFileUrl(filename),
    filename,
    dirname: filename.slice(0, filename.lastIndexOf('/')) || '/',
    resolve: (specifier: string) => {
      const res = resolver.resolve(String(specifier), filename, 'import');
      return res.format === 'builtin' ? res.id : toFileUrl(res.id);
    },
  };
}
