/**
 * `ModuleRecord` (09 §2): one loaded module. For CommonJS it is also the `module` object guest
 * code sees (`id`, `filename`, `path`, `exports`, `loaded`, `children`, `paths`, `parent`, `require`).
 */
import { posix } from '../shared/path';
import { nodeModulePaths, type ModuleFormat } from './resolver-constants';

/** Lifecycle of a record (09 §2). */
export type ModuleStatus = 'unlinked' | 'linking' | 'evaluating' | 'evaluated' | 'errored';

/** `require` function given to CommonJS modules (FR-5.2). */
export interface RequireFunction {
  (id: string): unknown;
  resolve: ((request: string, options?: { paths?: string[] }) => string) & { paths: (request: string) => string[] | null };
  cache: Record<string, ModuleRecord>;
  main: ModuleRecord | undefined;
  extensions: Record<string, unknown>;
}

/** Generator compiled from an ESM body: first `next()` links, second evaluates (09 §4.4). */
export type EsmBody = Generator<unknown, void, unknown> | AsyncGenerator<unknown, void, unknown>;

/** A loaded module (09 §2). */
export class ModuleRecord {
  readonly filename: string;
  readonly path: string;
  format: ModuleFormat;
  exports: unknown = {};
  status: ModuleStatus = 'unlinked';
  isAsync = false;
  evaluationPromise: Promise<void> | undefined;
  error: unknown;
  parent: ModuleRecord | undefined;
  readonly children: ModuleRecord[] = [];
  readonly paths: string[];
  loaded = false;
  require!: RequireFunction;

  /** ESM: namespace object with export getters. */
  namespace: Record<string, unknown> | undefined;
  /** ESM: static dependencies by specifier, in source order. */
  readonly deps = new Map<string, ModuleRecord>();
  /** ESM: compiled body (see {@link EsmBody}). */
  body: EsmBody | undefined;
  /** CommonJS seen from ESM: `{ default, …named }` (lazy). */
  cjsNamespace: Record<string, unknown> | undefined;

  constructor(
    public id: string,
    format: ModuleFormat,
    parent?: ModuleRecord,
  ) {
    this.filename = id;
    this.format = format;
    this.parent = parent;
    this.path = posix.dirname(id);
    this.paths = nodeModulePaths(this.path);
  }
}

/** File URL for an absolute path, encoded like Node's `pathToFileURL` (`import.meta.url`, ESM `sourceURL`). */
export function toFileUrl(path: string): string {
  const url = new URL('file://');
  url.pathname = path.replace(/%/g, '%25').replace(/\\/g, '%5C').replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/\t/g, '%09');
  return url.href;
}

/** Creates an empty ESM namespace object (`[Symbol.toStringTag]: 'Module'`). */
export function createNamespace(): Record<string, unknown> {
  const ns = Object.create(null) as Record<string | symbol, unknown>;
  Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module' });
  return ns as Record<string, unknown>;
}

/** Defines a live export getter on a namespace (`__export`). */
export function defineExport(ns: Record<string, unknown>, name: string, get: () => unknown): void {
  Object.defineProperty(ns, name, { get, enumerable: true, configurable: true });
}

/** Copies another namespace's exports except `default` (`__exportStar`). Existing names win. */
export function exportStar(ns: Record<string, unknown>, from: Record<string, unknown>): void {
  for (const key of Object.keys(from)) {
    if (key === 'default' || Object.prototype.hasOwnProperty.call(ns, key)) continue;
    defineExport(ns, key, () => from[key]);
  }
}
