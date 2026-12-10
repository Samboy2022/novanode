/**
 * Kernel-side `fs.watch` bookkeeping (07 §2.6, 10 §4, S6.2 AC5).
 *
 * Workers ask for a watch over `SyncCall watch-register` (blocking, but it only registers), and the
 * kernel answers future changes by posting `fs-events` back. Watches are owned per process so that a
 * dying process cannot leak them and a reused pooled worker cannot inherit them.
 *
 * `WatchRegistry` already implements the path→watcher indexing and coalescing (S2.3); this class adds
 * the two things the wire protocol needs: stable ids the worker can cancel with, and disposal on
 * process exit.
 */
import { systemError } from '../shared/errors';
import type { Logger } from '../shared/logger';
import type { KernelToWorker } from '../shared/protocol';
import type { MemoryVolume } from '../vfs/memory-volume';
import type { WatchHandle, WatchRegistry } from '../vfs/watchers';

/** Anything that can receive kernel messages (a `Worker`, a `MessagePort`, a test double). */
export interface WatchTarget {
  postMessage(msg: KernelToWorker, transfer?: Transferable[]): void;
}

/** A registered watch: the registry handle, the owning process and its target. */
interface Registration {
  handle: WatchHandle;
  pid: number;
  watchId: number;
  target: WatchTarget;
  /** Queued delivery so a burst of changes becomes one `fs-events` message. */
  pending: Array<{ type: 'change' | 'rename'; path: string }>;
  scheduled: boolean;
}

/** Options for {@link WatchManager}. */
export interface WatchManagerOptions {
  volume: MemoryVolume;
  registry: WatchRegistry;
  logger: Logger;
}

/**
 * Registry of live `fs.watch` calls, keyed by per-process id.
 *
 * Events are coalesced per `(type, path)` and flushed once per macrotask, so a process writing a
 * thousand files does not post a thousand messages to a watcher that is about to read the directory
 * anyway.
 */
export class WatchManager {
  private readonly byPid = new Map<number, Map<number, Registration>>();
  private nextWatchId = 1;
  private readonly log: Logger;

  constructor(private readonly opts: WatchManagerOptions) {
    this.log = opts.logger.child('fs.watch');
  }

  /** Number of live watches (diagnostics, tests). */
  get size(): number {
    let n = 0;
    for (const map of this.byPid.values()) n += map.size;
    return n;
  }

  /**
   * Registers a watch for `pid` and returns the id the worker will cancel with.
   *
   * `ENOENT`/`ENOTDIR` come from the registry, which resolves the path through symlinks first (so a
   * watch on a symlink follows the link, as Node does).
   */
  register(pid: number, path: string, recursive: boolean, persistent: boolean, target: WatchTarget): number {
    const watchId = this.nextWatchId++;
    const registration: Registration = {
      // Assigned below; the listener closes over `registration`, which is why it is built first.
      handle: undefined as unknown as WatchHandle,
      pid,
      watchId,
      target,
      pending: [],
      scheduled: false,
    };
    const handle = this.opts.registry.watch(path, { recursive, persistent }, (event) => {
      this.enqueue(registration, event.type, event.path);
    });
    registration.handle = handle;

    let forPid = this.byPid.get(pid);
    if (!forPid) this.byPid.set(pid, (forPid = new Map()));
    forPid.set(watchId, registration);
    this.log.debug('watch-register', { pid, watchId, path: handle.path, recursive });
    return watchId;
  }

  /** Cancels one watch. Unknown ids are ignored: a worker closing twice is not an error. */
  unregister(pid: number, watchId: number): void {
    const forPid = this.byPid.get(pid);
    const registration = forPid?.get(watchId);
    if (!registration) return;
    registration.pending.length = 0;
    registration.handle.close();
    forPid!.delete(watchId);
    if (forPid!.size === 0) this.byPid.delete(pid);
    this.log.debug('watch-unregister', { pid, watchId });
  }

  /** Drops every watch of a process (called on exit, so a dead process cannot leak listeners). */
  releaseAll(pid: number): void {
    const forPid = this.byPid.get(pid);
    if (!forPid) return;
    for (const registration of forPid.values()) {
      registration.pending.length = 0;
      registration.handle.close();
    }
    this.byPid.delete(pid);
    this.log.debug('watch-release-all', { pid });
  }

  /** Number of live watches for a process (diagnostics). */
  countFor(pid: number): number {
    return this.byPid.get(pid)?.size ?? 0;
  }

  private enqueue(registration: Registration, type: 'change' | 'rename', path: string): void {
    // Coalesce within the flush window: the same (type, path) twice is one event.
    if (!registration.pending.some((e) => e.type === type && e.path === path)) {
      registration.pending.push({ type, path });
    }
    if (registration.scheduled) return;
    registration.scheduled = true;
    queueMicrotask(() => this.flush(registration));
  }

  private flush(registration: Registration): void {
    registration.scheduled = false;
    if (registration.pending.length === 0) return;
    const events = registration.pending.splice(0, registration.pending.length);
    try {
      registration.target.postMessage({ type: 'fs-events', watchId: registration.watchId, events });
    } catch {
      // The worker is gone; its watches are released by `releaseAll` on exit.
      this.unregister(registration.pid, registration.watchId);
    }
  }

  /** Validates a watch path exists before registering, for a clearer error than a silent no-op. */
  static assertExists(volume: MemoryVolume, path: string): void {
    if (!volume.exists(path)) throw systemError('ENOENT', 'watch', path);
  }
}
