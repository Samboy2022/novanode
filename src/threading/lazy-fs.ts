/**
 * Lazy filesystem for lean spawn (07 §6, S3.5).
 *
 * - `LazyFsServer` (kernel) answers `lazy-read` / `lazy-stat` / `lazy-readdir` on a dedicated
 *   `MessagePort` per worker. In full mode a `lazy-read` also **promotes** the file into SharedVFS
 *   so every process can then read it synchronously (S3.5 AC4).
 * - `LazyFsClient` (worker) sends those requests and caches answers for the worker's lifetime;
 *   `vfs-sync` invalidates changed paths. Its cache is what lets a degraded worker read a lazy file
 *   synchronously *after* an async read loaded it.
 *
 * Messages are validated with the generated guards (golden rule 8); the server never throws across
 * the port.
 */
import { errorFromJSON, errorToJSON } from '../shared/errors';
import type { Logger } from '../shared/logger';
import { isLazyFsRequest, isLazyFsResponse } from '../shared/protocol.guards';
import type { LazyFsRequest, LazyFsResponse, LazyStat } from '../shared/protocol';
import type { MemoryVolume, StatResult } from '../vfs/memory-volume';
import type { SharedVFSController } from './shared-vfs';

/** Directory entry returned by `lazy-readdir`. */
export type LazyDirent = NonNullable<LazyFsResponse['entries']>[number];

/** Minimal port surface (a `MessagePort` or a test double). */
export interface PortLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent) => void) | null;
  close?(): void;
}

function toLazyStat(s: StatResult): LazyStat {
  return {
    kind: s.kind,
    mode: s.mode,
    size: s.size,
    ino: s.ino,
    nlink: s.nlink,
    mtimeMs: s.mtimeMs,
    atimeMs: s.atimeMs,
    ctimeMs: s.ctimeMs,
    birthtimeMs: s.birthtimeMs,
  };
}

/** Options for {@link LazyFsServer}. */
export interface LazyFsServerOptions {
  volume: MemoryVolume;
  logger: Logger;
  /** Full mode: promote read files into SharedVFS. */
  controller?: SharedVFSController;
}

/** Kernel side of the lazy FS. */
export class LazyFsServer {
  private readonly volume: MemoryVolume;
  private readonly controller: SharedVFSController | undefined;
  private readonly log: Logger;

  constructor(opts: LazyFsServerOptions) {
    this.volume = opts.volume;
    this.controller = opts.controller;
    this.log = opts.logger.child('lazy-fs');
  }

  /** Serves one worker's port. Returns a detach function. */
  attach(port: PortLike, pid: number): () => void {
    port.onmessage = (e: MessageEvent) => {
      if (!isLazyFsRequest(e.data)) {
        this.log.warn('protocol-violation: invalid lazy-fs request dropped', { pid }, pid);
        return;
      }
      const res = this.handle(e.data);
      const transfer = res.data ? [res.data.buffer as ArrayBuffer] : [];
      port.postMessage(res, transfer);
    };
    return () => {
      port.onmessage = null;
    };
  }

  /** Answers one request (pure apart from promotion). Never throws. */
  handle(req: LazyFsRequest): LazyFsResponse {
    try {
      switch (req.type) {
        case 'lazy-read': {
          const path = this.volume.realpath(req.path);
          const data = this.volume.readFile(path).slice(); // private copy, transferred
          const res: LazyFsResponse = { type: 'lazy-result', id: req.id, path, data };
          if (this.controller?.promote(path)) res.promoted = true;
          return res;
        }
        case 'lazy-stat': {
          const stat = toLazyStat(this.volume.stat(req.path, { follow: req.follow }));
          const path = req.follow ? this.volume.realpath(req.path) : req.path;
          return { type: 'lazy-result', id: req.id, path, stat };
        }
        case 'lazy-readdir': {
          const path = this.volume.realpath(req.path);
          const entries = this.volume.readdir(path, true).map((d) => ({ name: d.name, kind: d.kind }));
          return { type: 'lazy-result', id: req.id, path, entries };
        }
      }
    } catch (e) {
      return { type: 'lazy-result', id: req.id, error: errorToJSON(e) };
    }
  }
}

interface Pending {
  resolve: (r: LazyFsResponse) => void;
  reject: (e: unknown) => void;
}

/** Worker side of the lazy FS: async requests, cached for the worker's lifetime. */
export class LazyFsClient {
  private readonly port: PortLike;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly data = new Map<string, Uint8Array>();
  private readonly stats = new Map<string, LazyStat>();
  private readonly dirs = new Map<string, LazyDirent[]>();
  /** physical path → cache keys that resolved to it (for invalidation through symlinks). */
  private readonly aliases = new Map<string, Set<string>>();
  /** Requests sent (diagnostics, tests). */
  requests = 0;

  constructor(port: PortLike) {
    this.port = port;
    port.onmessage = (e: MessageEvent) => {
      if (!isLazyFsResponse(e.data)) return;
      const p = this.pending.get(e.data.id);
      if (!p) return;
      this.pending.delete(e.data.id);
      p.resolve(e.data);
    };
  }

  private request(req: LazyFsRequest extends infer R ? (R extends LazyFsRequest ? Omit<R, 'id'> : never) : never): Promise<LazyFsResponse> {
    const id = this.nextId++;
    this.requests++;
    return new Promise<LazyFsResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.port.postMessage({ ...req, id });
      } catch (e) {
        this.pending.delete(id);
        reject(e);
      }
    }).then((res) => {
      if (res.error) throw errorFromJSON(res.error);
      return res;
    });
  }

  private alias(physical: string | undefined, key: string): void {
    if (!physical || physical === key) return;
    let set = this.aliases.get(physical);
    if (!set) this.aliases.set(physical, (set = new Set()));
    set.add(key);
  }

  /** File bytes (cached). The returned array is shared with the cache: do not mutate it. */
  async read(path: string): Promise<Uint8Array> {
    const hit = this.data.get(path);
    if (hit) return hit;
    const res = await this.request({ type: 'lazy-read', path });
    const bytes = res.data ?? new Uint8Array(0);
    this.data.set(path, bytes);
    if (res.path) {
      this.data.set(res.path, bytes);
      this.alias(res.path, path);
    }
    return bytes;
  }

  /** `stat` / `lstat` (cached). */
  async stat(path: string, follow = true): Promise<LazyStat> {
    const key = `${follow ? 's' : 'l'}:${path}`;
    const hit = this.stats.get(key);
    if (hit) return hit;
    const res = await this.request({ type: 'lazy-stat', path, follow });
    this.stats.set(key, res.stat!);
    this.alias(res.path, key);
    return res.stat!;
  }

  /** Directory entries (cached). */
  async readdir(path: string): Promise<LazyDirent[]> {
    const hit = this.dirs.get(path);
    if (hit) return hit;
    const res = await this.request({ type: 'lazy-readdir', path });
    const entries = res.entries ?? [];
    this.dirs.set(path, entries);
    this.alias(res.path, path);
    return entries;
  }

  /** Cached bytes, if an earlier async read loaded them (sync reads in degraded mode). */
  cachedData(path: string): Uint8Array | undefined {
    return this.data.get(path);
  }

  /** Cached stat, if any. */
  cachedStat(path: string, follow = true): LazyStat | undefined {
    return this.stats.get(`${follow ? 's' : 'l'}:${path}`);
  }

  /** Cached directory entries, if any. */
  cachedDir(path: string): LazyDirent[] | undefined {
    return this.dirs.get(path);
  }

  /** Drops cache entries for changed paths (`vfs-sync`, 07 §6). */
  invalidate(paths: Iterable<string>): void {
    for (const p of paths) {
      const keys = [p, `s:${p}`, `l:${p}`, ...(this.aliases.get(p) ?? [])];
      this.aliases.delete(p);
      for (const k of keys) {
        this.data.delete(k);
        this.dirs.delete(k);
        this.stats.delete(k);
        if (!k.startsWith('s:') && !k.startsWith('l:')) {
          this.stats.delete(`s:${k}`);
          this.stats.delete(`l:${k}`);
        }
      }
    }
  }

  /** Rejects pending requests and closes the port. */
  close(): void {
    for (const p of this.pending.values()) p.reject(new Error('LazyFsClient closed'));
    this.pending.clear();
    this.port.onmessage = null;
    this.port.close?.();
  }
}
