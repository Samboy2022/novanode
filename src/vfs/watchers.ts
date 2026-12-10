/**
 * `WatchRegistry`: `fs.watch`-style change notifications (07 §2.6, FR-2.5, S2.3).
 *
 * - Watchers are indexed by the physical path they watch: `Map<path, Set<Watcher>>`.
 * - For each change at path P the registry walks P's ancestors (O(depth)): watchers on P itself,
 *   on P's parent (direct child, recursive or not) and on any further ancestor if recursive.
 * - Events are queued per watcher, merged per (type, path) within one tick, and delivered on the
 *   next microtask (well inside the 5 ms target). `close()` stops delivery immediately, including
 *   events already queued.
 */
import { systemError } from '../shared/errors';
import type { Logger } from '../shared/logger';
import type { Change, MemoryVolume, Unsubscribe } from './memory-volume';

/** One delivered event (07 §2.6). `path` is physical; `seq` is the volume seq of the op. */
export interface WatchEvent {
  type: 'change' | 'rename';
  path: string;
  seq: number;
}

export interface WatchOptions {
  recursive?: boolean;
  /** Kept for the worker's event loop (`persistent: false` doesn't keep a process alive). */
  persistent?: boolean;
}

export type WatchListener = (event: WatchEvent) => void;

/** Handle returned by {@link WatchRegistry.watch}. */
export interface WatchHandle {
  readonly id: number;
  /** Physical path being watched. */
  readonly path: string;
  readonly recursive: boolean;
  readonly persistent: boolean;
  close(): void;
}

interface Watcher extends WatchHandle {
  listener: WatchListener;
  queue: Map<string, WatchEvent>;
  closed: boolean;
}

const parentOf = (p: string): string | null => {
  if (p === '/') return null;
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
};

/** Change notifications on top of a {@link MemoryVolume}. */
export class WatchRegistry {
  private readonly byPath = new Map<string, Set<Watcher>>();
  private readonly pending = new Set<Watcher>();
  private flushScheduled = false;
  private nextId = 1;
  private readonly off: Unsubscribe;
  private readonly log: Logger;

  constructor(
    private readonly volume: MemoryVolume,
    opts: { logger: Logger; schedule?: (fn: () => void) => void },
  ) {
    this.log = opts.logger.child('vfs.watch');
    // Bind the host `queueMicrotask`: calling it as `this.schedule()` gives it a non-global receiver,
    // which browsers reject with "TypeError: Illegal invocation" (and the flush then never runs, so
    // no watcher ever fires).
    this.schedule = opts.schedule ?? ((fn: () => void) => queueMicrotask(fn));
    this.off = volume.on('op', (_op, result, seq) => this.onChanges(result.changes, seq));
  }

  private readonly schedule: (fn: () => void) => void;

  /** Number of open watchers. */
  get size(): number {
    let n = 0;
    for (const set of this.byPath.values()) n += set.size;
    return n;
  }

  /** Watches `path` (which must exist, like Node's `fs.watch`). */
  watch(path: string, opts: WatchOptions, listener: WatchListener): WatchHandle {
    let real: string;
    try {
      real = this.volume.realpath(path);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') throw systemError(code, 'watch', path);
      throw e;
    }
    const watcher: Watcher = {
      id: this.nextId++,
      path: real,
      recursive: opts.recursive ?? false,
      persistent: opts.persistent ?? true,
      listener,
      queue: new Map(),
      closed: false,
      close: () => this.remove(watcher),
    };
    let set = this.byPath.get(real);
    if (!set) this.byPath.set(real, (set = new Set()));
    set.add(watcher);
    this.log.debug('watch', { path: real, recursive: watcher.recursive, id: watcher.id });
    return watcher;
  }

  private remove(w: Watcher): void {
    if (w.closed) return;
    w.closed = true;
    w.queue.clear();
    this.pending.delete(w);
    const set = this.byPath.get(w.path);
    set?.delete(w);
    if (set && set.size === 0) this.byPath.delete(w.path);
  }

  private onChanges(changes: Change[], seq: number): void {
    if (this.byPath.size === 0) return;
    for (const change of changes) {
      const direct = parentOf(change.path);
      for (let at: string | null = change.path; at !== null; at = parentOf(at)) {
        const set = this.byPath.get(at);
        if (!set) continue;
        for (const w of set) {
          if (at === change.path || at === direct || w.recursive) this.enqueue(w, { type: change.type, path: change.path, seq });
        }
      }
    }
  }

  private enqueue(w: Watcher, event: WatchEvent): void {
    const key = `${event.type}\0${event.path}`;
    const existing = w.queue.get(key);
    if (existing) existing.seq = event.seq; // coalesced: keep first position, latest seq
    else w.queue.set(key, event);
    this.pending.add(w);
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      this.schedule(() => this.flush());
    }
  }

  private flush(): void {
    this.flushScheduled = false;
    const batch = [...this.pending];
    this.pending.clear();
    for (const w of batch) {
      const events = [...w.queue.values()];
      w.queue.clear();
      for (const event of events) {
        if (w.closed) break;
        try {
          w.listener(event);
        } catch (e) {
          this.log.error('watch listener threw', { error: String(e), path: w.path });
        }
      }
    }
  }

  /** Closes every watcher and detaches from the volume. */
  dispose(): void {
    for (const set of [...this.byPath.values()]) for (const w of [...set]) this.remove(w);
    this.off();
  }
}
