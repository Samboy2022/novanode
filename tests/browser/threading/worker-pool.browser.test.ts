import { afterEach, describe, expect, inject, it } from 'vitest';
import { NN_BUILD } from '../../../src/shared/build-info';
import { Logger } from '../../../src/shared/logger';
import type { KernelToWorker, WorkerConfig, WorkerToKernel } from '../../../src/shared/protocol';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SyncChannelController } from '../../../src/threading/sync-channel';
import { VfsBridge, createVfsSyncHandlers } from '../../../src/threading/vfs-bridge';
import { WorkerPool, type PooledWorker } from '../../../src/threading/worker-pool';
import { MemoryVolume } from '../../../src/vfs/memory-volume';

const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const createModuleWorker = () =>
  new Worker(new URL('../../../src/threading/worker-entry.ts', import.meta.url), { type: 'module' });

function makeConfig(isolated: boolean): WorkerConfig {
  return {
    instanceId: 'test-s4-1',
    build: NN_BUILD,
    mode: isolated ? 'full' : 'degraded',
    logLevel: 'debug',
    hostOrigin: 'https://host.localtest.me:5443',
    memoryBudgetMb: 64,
  };
}

/** Runs `__test-echo` on an acquired worker and waits for `started`, `stdout`, and `exit`. */
function execEcho(
  pooled: PooledWorker,
  pid: number,
  args: string[],
): Promise<{ firstInstructionMs: number; stdout: string; code: number }> {
  const t0 = performance.now();
  let firstInstructionMs = -1;
  const chunks: string[] = [];
  return new Promise((resolve, reject) => {
    pooled.worker.onmessage = (e: MessageEvent<WorkerToKernel>) => {
      const msg = e.data;
      if (msg.type === 'started') {
        if (firstInstructionMs < 0) firstInstructionMs = performance.now() - t0;
      } else if (msg.type === 'stdout') {
        if (firstInstructionMs < 0) firstInstructionMs = performance.now() - t0;
        chunks.push(dec(msg.data));
      } else if (msg.type === 'exit') {
        resolve({
          firstInstructionMs: firstInstructionMs < 0 ? performance.now() - t0 : firstInstructionMs,
          stdout: chunks.join(''),
          code: msg.code,
        });
      }
    };
    pooled.worker.onerror = (err) => reject(err);
    const execMsg: KernelToWorker = {
      type: 'exec',
      pid,
      ppid: 1,
      pgid: pid,
      command: { kind: 'builtin', entry: '__test-echo' },
      args,
      cwd: '/project',
      env: { HOME: '/home/user', PATH: '/usr/local/bin', NOVANODE: '1' },
      isShell: false,
      persistent: false,
      isWorkerThread: false,
    };
    pooled.worker.postMessage(execMsg);
  });
}

describe('S4.1 WorkerKernel bootstrap and WorkerPool', () => {
  const isolated = inject('isolated');
  const pools: WorkerPool[] = [];

  afterEach(() => {
    while (pools.length > 0) pools.pop()?.dispose();
  });

  function createPool(opts: { size?: number; budgetBytes?: number } = {}) {
    const logger = Logger.create({ level: 'debug' });
    const volume = new MemoryVolume({ budgetBytes: opts.budgetBytes ?? 16 * 1024 * 1024, logger });
    const vfs = isolated ? new SharedVFSController({ volume, logger, sizeMb: 64 }) : undefined;
    const bridge = new VfsBridge({ volume, logger, controller: vfs });
    const sync = isolated
      ? new SyncChannelController({ logger, handlers: createVfsSyncHandlers({ volume, controller: vfs }) })
      : undefined;
    const pool = new WorkerPool({
      size: opts.size,
      logger,
      volume,
      bridge,
      createWorker: createModuleWorker,
      init: {
        config: makeConfig(isolated),
        vfsSab: vfs?.sab,
        syncSab: sync?.sab,
      },
    });
    pools.push(pool);
    return { logger, volume, pool };
  }

  it('AC1: after boot, 2 workers are warm (ready received)', async () => {
    const { pool } = createPool();
    await pool.ready;
    expect(pool.size).toBe(2);
    expect(pool.warmCount).toBe(2);
  });

  it('AC2: acquire() with a warm worker returns in < 5 ms and spawn-to-first-instruction is fast', async () => {
    const { pool } = createPool();
    await pool.ready;

    const tAcquire = performance.now();
    const w = await pool.acquire();
    const acquireMs = performance.now() - tAcquire;
    // Generous ceiling for headless browser jitter, while checking warm pop is near-instant (< 5 ms).
    expect(acquireMs).toBeLessThan(5);

    const run = await execEcho(w, 100, ['hello', 'world']);
    // Spec target ≤ 50 ms on warm pool (generous 200 ms ceiling in CI per 04 S4.1).
    expect(run.firstInstructionMs).toBeLessThan(200);
    expect(run.stdout).toBe('hello world\n');
    expect(run.code).toBe(0);
    pool.discard(w);
  });

  it('AC3: single-use worker is terminated on discard and the pool refills in the background; empty pool logs pool-miss', async () => {
    const { pool, logger } = createPool({ size: 2 });
    await pool.ready;

    const w1 = await pool.acquire();
    const w2 = await pool.acquire();
    expect(w1.workerId).not.toBe(w2.workerId);

    // Pool is momentarily without warm workers (refilling in background); cold acquire logs pool-miss.
    const w3 = await pool.acquire();
    expect(new Set([w1.workerId, w2.workerId, w3.workerId]).size).toBe(3);
    expect(logger.entries().some((e) => e.msg === 'pool-miss')).toBe(true);

    pool.discard(w1);
    pool.discard(w2);
    pool.discard(w3);

    await pool.waitForRefill();
    expect(pool.warmCount).toBe(2);

    const w4 = await pool.acquire();
    expect([w1.workerId, w2.workerId, w3.workerId]).not.toContain(w4.workerId);
    pool.discard(w4);
  });

  it('AC4: on memory-pressure, the pool shrinks to 0 until pressure clears', async () => {
    const budgetBytes = 1024 * 1024; // 1 MiB
    const { pool, volume } = createPool({ size: 2, budgetBytes });
    await pool.ready;
    expect(pool.warmCount).toBe(2);

    // Cross 80 % budget → MemoryVolume emits memory-pressure → pool shrinks to 0.
    volume.apply({ op: 'write', path: '/project/big.bin', data: new Uint8Array(Math.floor(budgetBytes * 0.85)) });
    expect(pool.underMemoryPressure).toBe(true);
    expect(pool.warmCount).toBe(0);

    // Drop below 70 % re-arm threshold → pressure clears → pool refills back to 2.
    volume.apply({ op: 'rm', path: '/project/big.bin', recursive: false, force: true });
    expect(pool.underMemoryPressure).toBe(false);
    await pool.waitForRefill();
    expect(pool.warmCount).toBe(2);
  });
});
