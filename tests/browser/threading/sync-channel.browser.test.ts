import { describe, expect, inject, it } from 'vitest';
import { isWorkerToKernel } from '../../../src/shared/protocol.guards';
import { SyncChannelController, type SyncHandlers } from '../../../src/threading/sync-channel';
import { SyncChannelClient } from '../../../src/threading/sync-channel-client';
import { createVfsSyncHandlers } from '../../../src/threading/vfs-bridge';
import { dec, kernel, quietLogger, wrapWorker } from './helpers';

const newSyncWorker = () => new Worker(new URL('./workers/sync.worker.ts', import.meta.url), { type: 'module' });

/** Starts a worker whose `sync-call`s go to `controller`; resolves with its `done` payload. */
function run<T>(controller: SyncChannelController, cmd: Record<string, unknown>): Promise<T> {
  const { worker } = wrapWorker(newSyncWorker());
  return new Promise<T>((resolve) => {
    worker.addEventListener('message', (e: MessageEvent<{ kernel?: unknown; done?: T }>) => {
      if (e.data.kernel !== undefined) {
        if (isWorkerToKernel(e.data.kernel) && e.data.kernel.type === 'sync-call') void controller.handle(e.data.kernel);
        return;
      }
      if (e.data.done !== undefined) {
        worker.terminate();
        resolve(e.data.done);
      }
    });
    worker.postMessage({ sab: controller.sab, ...cmd });
  });
}

describe.runIf(inject('isolated'))('S3.4 SyncChannel blocking RPC', () => {
  it('AC1: 64 workers calling concurrently all get correct results', async () => {
    const { volume, controller: vfs } = kernel();
    const controller = new SyncChannelController({ logger: quietLogger(), handlers: createVfsSyncHandlers({ volume, controller: vfs }) });
    const results = await Promise.all(
      Array.from({ length: 64 }, (_, i) => run<{ seqs: number[] }>(controller, { cmd: 'writes', pid: 100 + i, count: 10 })),
    );
    for (const r of results) {
      expect(r.seqs).toHaveLength(10);
      expect([...r.seqs].sort((a, b) => a - b)).toEqual(r.seqs); // each worker's writes in order
    }
    const all = results.flatMap((r) => r.seqs);
    expect(new Set(all).size).toBe(640); // every write got its own seq
    for (let i = 0; i < 64; i++) expect(dec(volume.readFile(`/project/p${100 + i}-9.txt`))).toBe(`pid ${100 + i} #9`);
  }, 60_000);

  it('AC2: a 10 MiB result arrives in chunks transparently', async () => {
    const { volume } = kernel();
    const big = new Uint8Array(10 * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 7 + 3) & 255;
    volume.apply({ op: 'write', path: '/project/big.bin', data: big });
    let sum = 0;
    for (let i = 0; i < big.length; i++) sum = (sum + big[i]! * (i % 251)) % 1_000_000_007;
    // No SharedVFS controller → resolve-lazy-sync answers with the bytes.
    const controller = new SyncChannelController({ logger: quietLogger(), handlers: createVfsSyncHandlers({ volume }) });
    const r = await run<{ length: number; sum: number }>(controller, { cmd: 'big', pid: 7, path: '/project/big.bin' });
    expect(r).toEqual({ length: big.length, sum });
  }, 60_000);

  it('AC3: a stale handle (old generation) is ignored', async () => {
    let calls = 0;
    const controller = new SyncChannelController({ logger: quietLogger(), handlers: { 'vfs-op': () => ++calls } });
    const client = new SyncChannelClient(controller.sab, { pid: 5, post: () => {} });
    const handle = client.acquire();
    client.release(handle); // generation bumped
    await controller.handle({ pid: 5, handle, call: { kind: 'vfs-op', op: { op: 'rmdir', path: '/x' } } });
    expect(calls).toBe(0);
    expect(controller.staleDropped).toBe(1);
    expect(controller.isCurrent(handle)).toBe(false);

    // A reply that arrives after the worker timed out is dropped too.
    const slow: SyncHandlers = { 'vfs-op': () => new Promise((r) => setTimeout(() => r({ seq: 1 }), 600)) };
    const c2 = new SyncChannelController({ logger: quietLogger(), handlers: slow });
    const r = await run<{ error: string | null }>(c2, { cmd: 'timeout', pid: 9, timeoutMs: 200 });
    expect(r.error).toBe('ETIMEDOUT');
    await new Promise((res) => setTimeout(res, 700));
    expect(c2.staleDropped).toBe(1);
  });

  it('AC4: pool exhaustion waits 5 s, then EAGAIN', async () => {
    const controller = new SyncChannelController({ logger: quietLogger(), handlers: {} });
    const r = await run<{ error: string; waitedMs: number }>(controller, { cmd: 'exhaust', pid: 3 });
    expect(r.error).toBe('EAGAIN');
    expect(r.waitedMs).toBeGreaterThanOrEqual(4900);
    expect(r.waitedMs).toBeLessThan(7000);
  }, 20_000);

  it('unknown/unimplemented calls fail loudly with ERR_NOT_SUPPORTED', async () => {
    const controller = new SyncChannelController({ logger: quietLogger(), handlers: {} });
    const r = await run<{ error: string }>(controller, { cmd: 'timeout', pid: 4, timeoutMs: 5000 });
    expect(r.error).toBe('ERR_NOT_SUPPORTED');
  });
});
