import { describe, expect, inject, it } from 'vitest';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { LazyFsClient, LazyFsServer } from '../../../src/threading/lazy-fs';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { VfsBridge } from '../../../src/threading/vfs-bridge';
import { enc, quietLogger, wrapWorker } from './helpers';

type Reply = { ok?: unknown; error?: { code?: string; message?: string; path?: string } };

/** Degraded kernel: volume + bridge (no SharedVFS) + lazy FS server, and one worker. */
async function degradedSetup() {
  const logger = quietLogger();
  const volume = new MemoryVolume({ budgetBytes: 256 * 1024 * 1024, logger });
  volume.apply({ op: 'mkdir', path: '/project/src', recursive: true });
  volume.apply({ op: 'write', path: '/project/src/main.js', data: enc('console.log(1)') });
  volume.apply({ op: 'mkdir', path: '/project/node_modules/dep', recursive: true });
  volume.apply({ op: 'write', path: '/project/node_modules/dep/index.js', data: enc('module.exports = 42') });
  const bridge = new VfsBridge({ volume, logger });
  const server = new LazyFsServer({ volume, logger });
  const snapshot = volume.toSnapshot({ exclude: ['node_modules', '.vite', 'dist'] });
  const channel = new MessageChannel();
  server.attach(channel.port1, 100);
  const { worker, next } = wrapWorker(new Worker(new URL('./workers/degraded.worker.ts', import.meta.url), { type: 'module' }));
  worker.postMessage({ cmd: 'init', snapshot, lazyFsPort: channel.port2 }, [snapshot, channel.port2]);
  await next();
  bridge.addWorker(100, worker);
  const ask = async (cmd: Record<string, unknown>) => {
    worker.postMessage(cmd);
    return next<Reply>();
  };
  return { volume, bridge, worker, next, ask, snapshot };
}

describe('S3.5 Lazy filesystem and degraded-mode snapshot path', () => {
  it('AC1: the worker gets a transferred snapshot and reads project files synchronously', async () => {
    const { ask, worker, snapshot } = await degradedSetup();
    expect(snapshot.byteLength).toBe(0); // transferred, not copied
    expect(await ask({ cmd: 'readSync', path: '/project/src/main.js' })).toEqual({ ok: 'console.log(1)' });
    expect(await ask({ cmd: 'stats' })).toEqual({ ok: { requests: 0 } }); // no kernel round trip
    worker.terminate();
  });

  it('AC2 + AC3: lazy files throw ERR_SYNC_UNAVAILABLE until an async read loads and caches them', async () => {
    const { ask, worker } = await degradedSetup();
    const path = '/project/node_modules/dep/index.js';
    const before = await ask({ cmd: 'readSync', path });
    expect(before.error?.code).toBe('ERR_SYNC_UNAVAILABLE');
    expect(before.error?.message).toContain(path);
    expect(before.error?.path).toBe(path);
    expect(await ask({ cmd: 'readAsync', path })).toEqual({ ok: 'module.exports = 42' });
    expect(await ask({ cmd: 'readAsync', path })).toEqual({ ok: 'module.exports = 42' });
    expect(await ask({ cmd: 'stats' })).toEqual({ ok: { requests: 1 } }); // second read was cached
    expect(await ask({ cmd: 'readSync', path })).toEqual({ ok: 'module.exports = 42' });
    expect(await ask({ cmd: 'readdirAsync', path: '/project/node_modules/dep' })).toEqual({ ok: ['index.js'] });
    // Real misses outside lazy dirs are still ENOENT.
    expect((await ask({ cmd: 'readSync', path: '/project/nope.js' })).error?.code).toBe('ENOENT');
    worker.terminate();
  });

  it('P3.T5.5: degraded vfs-sync carries changed bytes and invalidates lazy caches', async () => {
    const { ask, next, worker, volume } = await degradedSetup();
    const path = '/project/node_modules/dep/index.js';
    await ask({ cmd: 'readAsync', path });
    volume.apply({ op: 'write', path: '/project/src/main.js', data: enc('console.log(2)') });
    volume.apply({ op: 'write', path: '/project/src/new.js', data: enc('new') });
    volume.apply({ op: 'write', path, data: enc('module.exports = 43') });
    expect(await next<{ synced: string }>()).toEqual({ synced: 'vfs-sync' }); // one batched message
    expect(await ask({ cmd: 'readSync', path: '/project/src/main.js' })).toEqual({ ok: 'console.log(2)' });
    expect(await ask({ cmd: 'readSync', path: '/project/src/new.js' })).toEqual({ ok: 'new' });
    expect((await ask({ cmd: 'readSync', path })).error?.code).toBe('ERR_SYNC_UNAVAILABLE'); // cache dropped
    expect(await ask({ cmd: 'readAsync', path })).toEqual({ ok: 'module.exports = 43' });
    volume.apply({ op: 'rm', path: '/project/src/new.js', recursive: false, force: false });
    await next();
    expect((await ask({ cmd: 'readSync', path: '/project/src/new.js' })).error?.code).toBe('ENOENT');
    worker.terminate();
  });

  it.runIf(inject('isolated'))('AC4: in full mode a lazy request promotes the file into SharedVFS for every worker', async () => {
    const logger = quietLogger();
    const volume = new MemoryVolume({ budgetBytes: 256 * 1024 * 1024, logger });
    const controller = new SharedVFSController({ volume, logger, sizeMb: 64 });
    new VfsBridge({ volume, logger, controller });
    volume.apply({ op: 'mkdir', path: '/project/node_modules/dep', recursive: true });
    volume.apply({ op: 'write', path: '/project/node_modules/dep/index.js', data: enc('promoted!') });
    const server = new LazyFsServer({ volume, logger, controller });
    const channel = new MessageChannel();
    server.attach(channel.port1, 100);
    const client = new LazyFsClient(channel.port2);
    const reader = () => wrapWorker(new Worker(new URL('./workers/reader.worker.ts', import.meta.url), { type: 'module' }));
    const read = async () => {
      const w = reader();
      w.worker.postMessage({ cmd: 'read-once', sab: controller.sab, path: '/project/node_modules/dep/index.js' });
      const r = await Promise.race([w.next<{ text: string }>(), new Promise<{ text: string }>((r) => setTimeout(() => r({ text: 'failed' }), 2000))]);
      w.worker.terminate();
      return r.text;
    };
    expect(await read()).toBe('failed'); // LAZY: another process cannot read it synchronously yet
    expect(new TextDecoder().decode(await client.read('/project/node_modules/dep/index.js'))).toBe('promoted!');
    expect(await read()).toBe('promoted!');
    client.close();
  });

  it('the server drops malformed requests (untrusted input)', () => {
    const logger = quietLogger();
    const volume = new MemoryVolume({ budgetBytes: 1024 * 1024, logger });
    const server = new LazyFsServer({ volume, logger });
    const sent: unknown[] = [];
    const port = { onmessage: null as ((e: MessageEvent) => void) | null, postMessage: (m: unknown) => sent.push(m) };
    server.attach(port, 1);
    port.onmessage!({ data: { type: 'lazy-read', id: 1, path: '/x', extra: true } } as MessageEvent);
    port.onmessage!({ data: { type: 'lazy-read', id: 2, path: '/missing' } } as MessageEvent);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'lazy-result', id: 2, error: { code: 'ENOENT' } });
  });
});
