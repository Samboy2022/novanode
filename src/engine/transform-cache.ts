/**
 * `TransformCache` (09 §4.6, FR-5.6, S5.5): transformed module bodies keyed by
 * `sha1(path):mtimeMs:fnv1a64(content):TRANSFORMER_VERSION:flags`.
 *
 * - Tier 1: in-worker LRU `Map` (2,000 entries).
 * - Tier 2: IndexedDB `nn-transform` (shared by all workers, LRU 100 MiB, written async).
 *
 * `require()` is synchronous and IndexedDB is not, so tier 2 is read ahead of time: each entry
 * point keeps a manifest of the keys its last run used, and {@link TransformCache.prefetch} loads
 * those into tier 1 before the entry runs. Changed files simply miss (their key changed).
 */
import { sha1 } from '@noble/hashes/legacy';
import { bytesToHex } from '@noble/hashes/utils';
import { TRANSFORM_CACHE_ENTRIES, TRANSFORM_IDB_BYTES, TRANSFORM_IDB_NAME, TRANSFORMER_VERSION } from '../shared/constants';
import { utf8Encode } from '../shared/encoding';
import { fnv1a64 } from '../shared/hash';
import type { Logger } from '../shared/logger';
import { idbRequest, idbTransaction, openIdb } from '../persistence/idb';

/** Tier-2 storage behind {@link TransformCache}. */
export interface TransformStore {
  /** Values for `keys` (`undefined` where missing). */
  getMany(keys: readonly string[]): Promise<Array<string | undefined>>;
  /** Stores `value` under `key` (fire-and-forget; errors are logged, never thrown). */
  put(key: string, value: string): Promise<void>;
}

/** Counters exposed through diagnostics (S5.5 AC1). */
export interface TransformCacheStats {
  hits: number;
  misses: number;
  /** Transforms actually performed (incremented by the engine). */
  transforms: number;
  prefetched: number;
}

/** Options for {@link TransformCache}. */
export interface TransformCacheOptions {
  store?: TransformStore;
  maxEntries?: number;
  /** Override for tests (S5.5 AC3). */
  version?: number;
  logger?: Logger;
}

const pathHashes = new Map<string, string>();
function pathHash(path: string): string {
  let h = pathHashes.get(path);
  if (h === undefined) {
    h = bytesToHex(sha1(utf8Encode(path)));
    pathHashes.set(path, h);
  }
  return h;
}

/** Two-tier cache of transformed module bodies. */
export class TransformCache {
  readonly stats: TransformCacheStats = { hits: 0, misses: 0, transforms: 0, prefetched: 0 };
  private readonly lru = new Map<string, string>();
  private readonly used = new Set<string>();
  private readonly maxEntries: number;
  private readonly version: number;
  private readonly log: Logger | undefined;

  constructor(private readonly opts: TransformCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? TRANSFORM_CACHE_ENTRIES;
    this.version = opts.version ?? TRANSFORMER_VERSION;
    this.log = opts.logger?.child('transform-cache');
  }

  /** Cache key for one file and transform flags (09 §4.6). */
  key(path: string, mtimeMs: number, content: string | Uint8Array, flags: string): string {
    return `${pathHash(path)}:${Math.trunc(mtimeMs)}:${fnv1a64(content)}:${this.version}:${flags}`;
  }

  /** Tier-1 lookup (tier 2 arrives through {@link prefetch}). */
  get(key: string): string | undefined {
    const hit = this.lru.get(key);
    if (hit === undefined) {
      this.stats.misses++;
      return undefined;
    }
    this.lru.delete(key);
    this.lru.set(key, hit);
    this.used.add(key);
    this.stats.hits++;
    return hit;
  }

  /** Called with every pending tier-2 write (the runtime keeps the event loop alive for it). */
  onWrite: ((pending: Promise<void>) => void) | undefined;

  /** Stores a transform in tier 1 and (asynchronously) tier 2. */
  set(key: string, code: string): void {
    this.remember(key, code);
    this.used.add(key);
    this.write(key, code);
  }

  private write(key: string, value: string): Promise<void> {
    const store = this.opts.store;
    if (!store) return Promise.resolve();
    const p = store.put(key, value).catch((err: unknown) => this.log?.debug('tier-2 write failed', { err: String(err) }));
    this.onWrite?.(p);
    return p;
  }

  private remember(key: string, code: string): void {
    this.lru.delete(key);
    this.lru.set(key, code);
    while (this.lru.size > this.maxEntries) this.lru.delete(this.lru.keys().next().value!);
  }

  /** Loads the transforms the last run of `entry` used into tier 1. Never throws. */
  async prefetch(entry: string): Promise<void> {
    const store = this.opts.store;
    if (!store) return;
    try {
      const [manifest] = await store.getMany([this.manifestKey(entry)]);
      if (!manifest) return;
      const keys = (JSON.parse(manifest) as unknown[]).filter((k): k is string => typeof k === 'string');
      const values = await store.getMany(keys);
      keys.forEach((k, i) => {
        const v = values[i];
        if (v !== undefined) {
          this.remember(k, v);
          this.stats.prefetched++;
        }
      });
    } catch (err) {
      this.log?.debug('prefetch failed', { err: String(err) });
    }
  }

  /** Records which keys this run used, for the next {@link prefetch} of `entry`. */
  saveManifest(entry: string): Promise<void> {
    if (this.used.size === 0) return Promise.resolve();
    return this.write(this.manifestKey(entry), JSON.stringify([...this.used]));
  }

  private manifestKey(entry: string): string {
    return `manifest:${pathHash(entry)}:${this.version}`;
  }
}

interface StoredEntry {
  key: string;
  value: string;
  size: number;
  atime: number;
}

/** Tier 2 in IndexedDB `nn-transform`, evicting least recently used entries over `maxBytes`. */
export class IdbTransformStore implements TransformStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(
    private readonly name: string = TRANSFORM_IDB_NAME,
    private readonly maxBytes: number = TRANSFORM_IDB_BYTES,
  ) {}

  private db(): Promise<IDBDatabase> {
    this.dbPromise ??= openIdb(this.name, 1, (db) => {
      const entries = db.createObjectStore('entries', { keyPath: 'key' });
      entries.createIndex('atime', 'atime');
      db.createObjectStore('meta');
    });
    return this.dbPromise;
  }

  async getMany(keys: readonly string[]): Promise<Array<string | undefined>> {
    if (keys.length === 0) return [];
    const db = await this.db();
    return idbTransaction(db, 'entries', 'readwrite', async (tx) => {
      const store = tx.objectStore('entries');
      const now = Date.now();
      const rows = await Promise.all(keys.map((k) => idbRequest(store.get(k) as IDBRequest<StoredEntry | undefined>)));
      for (const row of rows) {
        if (row && now - row.atime > 60_000) store.put({ ...row, atime: now });
      }
      return rows.map((r) => r?.value);
    });
  }

  async put(key: string, value: string): Promise<void> {
    const db = await this.db();
    const size = value.length * 2;
    let total = await idbTransaction(db, ['entries', 'meta'], 'readwrite', async (tx) => {
      const entries = tx.objectStore('entries');
      const meta = tx.objectStore('meta');
      const old = await idbRequest(entries.get(key) as IDBRequest<StoredEntry | undefined>);
      const bytes = ((await idbRequest(meta.get('bytes') as IDBRequest<number | undefined>)) ?? 0) - (old?.size ?? 0) + size;
      entries.put({ key, value, size, atime: Date.now() } satisfies StoredEntry);
      meta.put(bytes, 'bytes');
      return bytes;
    });
    if (total <= this.maxBytes) return;
    const target = this.maxBytes * 0.9;
    await idbTransaction(db, ['entries', 'meta'], 'readwrite', (tx) => {
      const entries = tx.objectStore('entries');
      const cursorReq = entries.index('atime').openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || total <= target) {
          tx.objectStore('meta').put(total, 'bytes');
          return;
        }
        total -= (cursor.value as StoredEntry).size;
        cursor.delete();
        cursor.continue();
      };
    });
  }
}
