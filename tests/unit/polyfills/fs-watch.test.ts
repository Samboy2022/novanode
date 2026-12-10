/**
 * S6.2 AC5: `fs.watch` wiring between the kernel `WatchManager` and the worker's `FSWatcher`.
 *
 * This is a unit test on purpose: it exercises the exact pair production uses (a `WatchRegistry` on
 * the volume, a `WatchManager` posting `fs-events`, a `WorkerWatcherRegistry` turning them into Node
 * events) without a browser, so a wiring mistake is found in milliseconds.
 */
import { describe, expect, it, vi } from 'vitest';
import { Logger } from '../../../src/shared/logger';
import type { KernelToWorker } from '../../../src/shared/protocol';
import { WatchManager } from '../../../src/threading/watch-manager';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { WatchRegistry } from '../../../src/vfs/watchers';
import { WorkerWatcherRegistry } from '../../../src/polyfills/node/fs-watch';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** A `SyncChannelClient` stand-in that answers the two watch calls against a real `WatchManager`. */
function fakeSyncWithWatches(manager: WatchManager, target: { postMessage: (m: KernelToWorker) => void }) {
  return {
    call(call: { kind: string; path?: string; recursive?: boolean; persistent?: boolean; watchId?: number }): unknown {
      if (call.kind === 'watch-register') {
        return { watchId: manager.register(100, call.path!, call.recursive ?? false, call.persistent ?? true, target) };
      }
      if (call.kind === 'watch-unregister') {
        manager.unregister(100, call.watchId!);
        return { ok: true };
      }
      return { ok: true };
    },
  };
}

describe('S6.2 AC5 fs.watch', () => {
  it('delivers a change event for a write that happens after registration', async () => {
    const logger = Logger.create({ level: 'error' });
    const volume = new MemoryVolume({ budgetBytes: 8 * 1024 * 1024, logger });
    const registry = new WatchRegistry(volume, { logger });
    const manager = new WatchManager({ volume, registry, logger });

    // The worker side: `postMessage` is what the kernel uses to deliver `fs-events`.
    const events: Array<{ watchId: number; events: Array<{ type: 'change' | 'rename'; path: string }> }> = [];
    const target = { postMessage: (m: KernelToWorker) => void events.push(m as never) };

    const client = fakeSyncWithWatches(manager, target);
    const workers = new WorkerWatcherRegistry(() => client as never);

    volume.apply({ op: 'write', path: '/project/w.txt', data: enc('v1') });
    const watcher = workers.watch('/project/w.txt', {}, (event, filename) => {
      void event;
      void filename;
    });
    expect(manager.size).toBe(1);

    // A later write, from "another process" (the kernel), must reach the watcher.
    volume.apply({ op: 'write', path: '/project/w.txt', data: enc('v2') });
    await Promise.resolve();
    await Promise.resolve();

    expect(events.length).toBeGreaterThan(0);
    const batch = events[0]!;
    expect(batch.events.some((e) => e.path === '/project/w.txt')).toBe(true);

    // And the worker registry turns it into a Node event on the FSWatcher.
    const listener = vi.fn();
    watcher.on('change', listener);
    const delivered = workers.dispatch({ watchId: batch.watchId, events: batch.events });
    expect(delivered).toBe(true);
    expect(listener).toHaveBeenCalled();

    watcher.close();
    expect(manager.size).toBe(0);
    // A batch arriving after close is dropped, not an error.
    expect(workers.dispatch({ watchId: batch.watchId, events: batch.events })).toBe(false);
  });

  it('releaseAll drops a dead process watchers', () => {
    const logger = Logger.create({ level: 'error' });
    const volume = new MemoryVolume({ budgetBytes: 8 * 1024 * 1024, logger });
    const registry = new WatchRegistry(volume, { logger });
    const manager = new WatchManager({ volume, registry, logger });
    volume.apply({ op: 'write', path: '/project/a.txt', data: enc('x') });

    const target = { postMessage: () => undefined };
    manager.register(100, '/project/a.txt', false, true, target);
    manager.register(100, '/project/a.txt', false, true, target);
    expect(manager.countFor(100)).toBe(2);
    manager.releaseAll(100);
    expect(manager.countFor(100)).toBe(0);
    expect(manager.size).toBe(0);
  });

  it('a missing path is ENOENT, as Node reports', () => {
    const logger = Logger.create({ level: 'error' });
    const volume = new MemoryVolume({ budgetBytes: 8 * 1024 * 1024, logger });
    expect(() => WatchManager.assertExists(volume, '/project/nope.txt')).toThrow(/no such file/);
  });
});
