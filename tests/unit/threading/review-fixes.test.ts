import { describe, expect, it } from 'vitest';
import { NN_BUILD } from '../../../src/shared/build-info';
import { Logger } from '../../../src/shared/logger';
import type { KernelToWorker, WorkerConfig, WorkerToKernel } from '../../../src/shared/protocol';
import { resolveCommand } from '../../../src/threading/command-resolver';
import { createProcessStdio } from '../../../src/threading/kernel-pipe';
import { ProcessControl } from '../../../src/threading/process-control';
import { ProcessManager } from '../../../src/threading/process-manager';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { createSyncChannelBuffer, S, slotWord, W } from '../../../src/threading/sync-channel';
import { SyncChannelClient } from '../../../src/threading/sync-channel-client';
import { VfsBridge } from '../../../src/threading/vfs-bridge';
import { WorkerPool, type WorkerLike } from '../../../src/threading/worker-pool';
import { StdioBatcher } from '../../../src/threading/worker-stdio';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { TEST_TARGET_NAMES } from '../../support/test-targets';
import { createInProcessWorker } from './worker-pool.test';

const logger = Logger.create({ level: 'error' });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const config: WorkerConfig = { instanceId: 'review', build: NN_BUILD, mode: 'full', logLevel: 'error', hostOrigin: 'https://h.test', memoryBudgetMb: 64 };

/** A fake worker that records every kernel message and answers `init` with `ready`. */
function recordingWorker(log: KernelToWorker[]) {
  const w: WorkerLike & { fire: (data: unknown) => void; fail: () => void } = {
    onmessage: null,
    onerror: null,
    postMessage(msg) {
      log.push(msg);
      if (msg.type === 'init') queueMicrotask(() => w.onmessage?.({ data: { type: 'ready', workerId: `w${log.length}`, build: NN_BUILD } } as MessageEvent));
    },
    terminate() {},
    fire(data) {
      w.onmessage?.({ data } as MessageEvent);
    },
    fail() {
      w.onerror?.({ message: 'boom', preventDefault() {} } as unknown as ErrorEvent);
    },
  };
  return w;
}

describe('Phase 4 review fixes', () => {
  it('#1 concurrent spawns never exceed maxProcesses', async () => {
    const volume = new MemoryVolume({ budgetBytes: 16 << 20, logger });
    const pool = new WorkerPool({ size: 0, logger, init: { config: { ...config, mode: 'degraded' } }, createWorker: () => createInProcessWorker().worker });
    const pm = new ProcessManager({ volume, pool, logger, maxProcesses: 4, builtinCommands: TEST_TARGET_NAMES });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => pm.spawn('__test-sleep', ['5000'])));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(4);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(4);
    for (const r of rejected) expect(r.reason).toMatchObject({ code: 'ERR_PROCESS_LIMIT' });
    expect(pm.activeCount).toBe(4);
    pm.dispose();
  });

  it('#2 new workers start on the current SharedVFS buffer, and warming workers get vfs-remap', async () => {
    const volume = new MemoryVolume({ budgetBytes: 16 << 20, logger });
    const vfs = new SharedVFSController({ volume, logger, sizeMb: 64, autoCompact: false });
    const bridge = new VfsBridge({ volume, logger, controller: vfs });
    const sent: KernelToWorker[][] = [];
    const pool = new WorkerPool({
      size: 1,
      logger,
      bridge,
      init: { config, vfsSab: () => vfs.sab },
      createWorker: () => {
        const log: KernelToWorker[] = [];
        sent.push(log);
        return recordingWorker(log);
      },
    });
    await pool.ready;
    const first = sent[0]!.find((m) => m.type === 'init') as Extract<KernelToWorker, { type: 'init' }>;
    expect(first.vfsSab).toBe(vfs.sab);
    await vfs.compact(); // the idle warm worker is told to remap
    expect(sent[0]!.some((m) => m.type === 'vfs-remap')).toBe(true);
    const pooled = await pool.acquire(); // takes the warm one, refills in the background
    pool.discard(pooled);
    await pool.waitForRefill();
    const latest = sent.at(-1)!.find((m) => m.type === 'init') as Extract<KernelToWorker, { type: 'init' }>;
    expect(latest.vfsSab).toBe(vfs.sab);
    expect(vfs.generation).toBe(1);
    pool.dispose();
  });

  it('#3 unread output streams are capped; a reader that keeps up loses nothing', async () => {
    const stdio = createProcessStdio({ pid: 1, unreadCapBytes: 10, onStdinData: () => {}, onStdinEof: () => {}, onKill: () => true, onResize: () => {} });
    const reader = stdio.handle.stdout.getReader();
    const got: number[] = [];
    for (let i = 0; i < 6; i++) {
      stdio.pushStdout(new Uint8Array(4).fill(i));
      const { value } = await reader.read();
      got.push(...value!);
    }
    stdio.finish(0);
    expect(got).toHaveLength(24);
    const dropped = stdio.droppedBytes();
    expect(dropped.stdout).toBe(0);
    expect(dropped.output).toBe(16); // 24 bytes pushed; whole chunks kept while ≤ 10 bytes: 2 × 4
    expect(dropped.stderr).toBe(0);
    expect([...new Uint8Array(await new Response(stdio.handle.output).arrayBuffer())]).toEqual([4, 4, 4, 4, 5, 5, 5, 5]);
  });

  it('#4 only spawn-sync / stdin-read-sync are interruptible, and a handled SIGINT clears the flag', async () => {
    const sab = createSyncChannelBuffer();
    const i32 = new Int32Array(sab);
    const control = new ProcessControl();
    const client = new SyncChannelClient(sab, {
      pid: 1,
      interrupted: () => control.takeInterrupt(),
      post: (m) => {
        if (m.type === 'sync-call' && m.call.kind === 'vfs-op') {
          const slot = m.handle & 0xffff;
          i32[slotWord(slot, W.LENGTH)] = 4;
          i32[slotWord(slot, W.FLAGS)] = 1 | 4;
          new Uint8Array(sab).set(new TextEncoder().encode('null'), slot * 16384 + 32);
          Atomics.store(i32, slotWord(slot, W.STATUS), S.COMPLETE);
        }
      },
    });
    control.interrupt(2);
    expect(client.call({ kind: 'vfs-op', op: { op: 'rmdir', path: '/a' } })).toBeNull(); // not aborted
    expect(control.interruptFlag).toBe(2);
    expect(() => client.call({ kind: 'spawn-sync', command: 'x', args: [], opts: {} })).toThrow(expect.objectContaining({ code: 'EINTR' }));

    // Worker side: a SIGINT the guest handles clears the flag.
    const { worker, kernel } = createInProcessWorker();
    const ctl = new ProcessControl();
    const out: WorkerToKernel[] = [];
    worker.onmessage = (e) => out.push(e.data as WorkerToKernel);
    worker.postMessage({ type: 'init', config, controlSab: ctl.sab });
    worker.postMessage({ type: 'exec', pid: 100, ppid: 1, pgid: 100, command: { kind: 'builtin', entry: '__test-signal' }, args: ['handle', 'SIGINT'], cwd: '/project', env: {}, isShell: false, persistent: false, isWorkerThread: false });
    await tick(5);
    ctl.interrupt(2);
    worker.postMessage({ type: 'signal', signal: 'SIGINT' });
    await tick(5);
    expect(kernel.hasExited).toBe(false);
    expect(ctl.interruptFlag).toBe(0);
    worker.terminate();
  });

  it('#5 stdio copies written bytes and keeps stdout/stderr order', () => {
    const frames: Array<{ type: string; text: string }> = [];
    const b = new StdioBatcher((m) => {
      if (m.type === 'stdout' || m.type === 'stderr') frames.push({ type: m.type, text: new TextDecoder().decode(m.data) });
    });
    b.setPid(5);
    const buf = new TextEncoder().encode('one\n');
    b.write('stdout', buf);
    buf.fill(33); // caller reuses its buffer
    b.write('stderr', 'two\n');
    b.write('stdout', 'three\n');
    b.flushAll();
    expect(frames).toEqual([
      { type: 'stdout', text: 'one\n' },
      { type: 'stderr', text: 'two\n' },
      { type: 'stdout', text: 'three\n' },
    ]);
  });

  it('#6 __test-* commands resolve only when registered', () => {
    const volume = new MemoryVolume({ budgetBytes: 1 << 20, logger });
    expect(resolveCommand(volume, '__test-echo', { cwd: '/project', env: {} })).toBeNull();
    expect(resolveCommand(volume, '__test-echo', { cwd: '/project', env: {}, builtinCommands: TEST_TARGET_NAMES })).toEqual({ kind: 'builtin', entry: '__test-echo' });
  });

  it('#7 an idle warm worker that crashes is replaced, never handed out', async () => {
    const workers: Array<ReturnType<typeof recordingWorker>> = [];
    const pool = new WorkerPool({
      size: 1,
      logger,
      init: { config },
      createWorker: () => {
        const w = recordingWorker([]);
        workers.push(w);
        return w;
      },
    });
    await pool.ready;
    expect(pool.warmCount).toBe(1);
    workers[0]!.fail();
    expect(pool.warmCount).toBe(0);
    await pool.waitForRefill();
    expect(pool.warmCount).toBe(1);
    const got = await pool.acquire();
    expect(got.worker).toBe(workers[1]);
    pool.dispose();
  });
});
