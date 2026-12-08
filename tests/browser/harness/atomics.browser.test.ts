import { describe, expect, inject, it } from 'vitest';

/**
 * A classic worker (built from a Blob, like `__worker__.js` is classic) that blocks with
 * `Atomics.wait` until the page notifies it, then reports how it woke up.
 */
const WORKER_SOURCE = `
self.onmessage = (e) => {
  const view = new Int32Array(e.data);
  Atomics.store(view, 1, 1);                    // "I am about to wait"
  const result = Atomics.wait(view, 0, 0, 5000); // blocks this worker only
  self.postMessage({ result, value: Atomics.load(view, 0) });
};
`;

function startWorker(): Worker {
  const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  return worker;
}

describe('S1.3 browser harness: SharedArrayBuffer + Atomics.wait in a worker', () => {
  const isolated = inject('isolated');

  it.runIf(isolated)('AC2: page is isolated and a worker blocks on Atomics.wait until notified', async () => {
    expect(self.crossOriginIsolated).toBe(true);
    const sab = new SharedArrayBuffer(8);
    const view = new Int32Array(sab);
    const worker = startWorker();
    const done = new Promise<{ result: string; value: number }>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<{ result: string; value: number }>) => resolve(e.data);
      worker.onerror = (e) => reject(new Error(e.message));
    });
    worker.postMessage(sab);

    // Wait (without blocking the page) until the worker says it is about to block.
    const deadline = performance.now() + 5000;
    while (Atomics.load(view, 1) !== 1) {
      if (performance.now() > deadline) throw new Error('worker never started waiting');
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 20));
    Atomics.store(view, 0, 42);
    Atomics.notify(view, 0);

    const msg = await done;
    worker.terminate();
    // 'ok' if woken by notify; 'not-equal' if the store landed before the wait began. Never 'timed-out'.
    expect(['ok', 'not-equal']).toContain(msg.result);
    expect(msg.value).toBe(42);
  });

  it.runIf(!isolated)('degraded: without COOP/COEP there is no SharedArrayBuffer', () => {
    expect(self.crossOriginIsolated).toBe(false);
    expect(typeof SharedArrayBuffer).toBe('undefined');
  });
});
