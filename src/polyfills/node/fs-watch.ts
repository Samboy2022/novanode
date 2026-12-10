/**
 * Worker half of `fs.watch` (07 §2.6, 10 §4, S6.2 AC5).
 *
 * The kernel owns change detection (`WatchManager` + `WatchRegistry`); this side registers a watcher
 * over `SyncChannel` and turns the `fs-events` messages that come back into Node's `FSWatcher`.
 *
 * The `FSWatcher` object matters as much as the events: packages do `watcher.on('change', fn)`,
 * `watcher.close()` and inspect `watcher.filename`. It is an `EventEmitter`, so it is created from the
 * vendored `events` class rather than a hand-rolled listener map.
 */
import { EventEmitter } from 'events';
import { systemError } from '../../shared/errors';
import type { SyncChannelClient } from '../../threading/sync-channel-client';

/** Minimum `fs.watchFile`-style poll interval Node allows (10 §4). */
export const WATCHFILE_MIN_INTERVAL_MS = 100;
/** Node's default `fs.watchFile` interval (10 §4). */
export const WATCHFILE_DEFAULT_INTERVAL_MS = 5007;

/** The `fs-events` payload the kernel posts back. */
export interface FsEventBatch {
  watchId: number;
  events: Array<{ type: 'change' | 'rename'; path: string }>;
}

/** A live watcher, as `fs.watch` returns it. */
export interface FsWatcher extends EventEmitter {
  readonly filename: string | null;
  close(): void;
}

/** The concrete object stored in the registry (`filename` is assigned, not readonly internally). */
type LiveWatcher = EventEmitter & { filename: string | null; close(): void };

/** Options accepted by `fs.watch`. */
export interface WatchOptions {
  persistent?: boolean;
  recursive?: boolean;
  encoding?: string;
}

/**
 * Registry of this process's watchers.
 *
 * `dispatch` is called from the worker's message router for every `fs-events` frame; an unknown id is
 * dropped silently because a `close()` racing a queued batch is normal.
 */
export class WorkerWatcherRegistry {
  private readonly watchers = new Map<number, { watcher: LiveWatcher; path: string }>();

  constructor(private readonly sync: () => SyncChannelClient | undefined) {}

  /** Number of live watchers (diagnostics, tests). */
  get size(): number {
    return this.watchers.size;
  }

  /**
   * `fs.watch(path, [options], listener)`.
   *
   * Without `SharedArrayBuffer` there is no channel to register over, so this throws
   * `ERR_SYNC_UNAVAILABLE` naming the path rather than returning a watcher that never fires.
   */
  watch(path: string, options: WatchOptions | string | undefined, listener?: (event: string, filename: string | null) => void): FsWatcher {
    const opts: WatchOptions = typeof options === 'string' ? { encoding: options } : (options ?? {});
    const sync = this.sync();
    if (!sync) {
      throw systemError('ENOSYS', 'watch', path);
    }

    const emitter = new EventEmitter() as LiveWatcher;
    const recursive = opts.recursive ?? false;
    const persistent = opts.persistent ?? true;
    const { watchId } = sync.call({ kind: 'watch-register', path, recursive, persistent }) as { watchId: number };

    emitter.filename = path;
    emitter.close = () => {
      if (!this.watchers.has(watchId)) return;
      this.watchers.delete(watchId);
      try {
        sync.call({ kind: 'watch-unregister', watchId });
      } catch {
        // The process is exiting; the kernel releases its watches on exit anyway.
      }
      emitter.emit('close');
    };

    // The vendored emitter types listeners as `(...args: unknown[]) => void`, so the Node-shaped
    // signature is restored here rather than loosening the public type.
    if (listener) {
      emitter.on('change', (...args: unknown[]) => listener(String(args[0]), (args[1] as string | null) ?? null));
    }

    this.watchers.set(watchId, { watcher: emitter, path });
    // Node emits `listening` on the next tick once the watch is active.
    queueMicrotask(() => emitter.emit('listening'));
    return emitter;
  }

  /** Routes one kernel batch to its watcher. Returns false if the id is unknown (closed). */
  dispatch(batch: FsEventBatch): boolean {
    const entry = this.watchers.get(batch.watchId);
    if (!entry) return false;
    for (const event of batch.events) {
      // Node's listener signature is `(eventType, filename)`.
      entry.watcher.emit(event.type, event.path);
      entry.watcher.emit('change', event.type, event.path);
    }
    return true;
  }

  /** Closes every watcher (process exit). */
  closeAll(): void {
    for (const { watcher } of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // Already closing.
      }
    }
    this.watchers.clear();
  }
}
