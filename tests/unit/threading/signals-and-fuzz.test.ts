import { TEST_TARGET_NAMES } from '../../support/test-targets';
import { describe, expect, it } from 'vitest';
import { ProcessHandle } from '../../../src/sdk/process-handle';
import { NN_BUILD } from '../../../src/shared/build-info';
import { CRASH_REPORT_LOG_LINES } from '../../../src/shared/constants';
import { Logger } from '../../../src/shared/logger';
import type { WorkerConfig } from '../../../src/shared/protocol';
import { PC } from '../../../src/threading/process-control';
import { ProcessManager } from '../../../src/threading/process-manager';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SyncChannelController } from '../../../src/threading/sync-channel';
import { VfsBridge, createVfsSyncHandlers } from '../../../src/threading/vfs-bridge';
import { WorkerPool } from '../../../src/threading/worker-pool';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { createInProcessWorker } from './worker-pool.test';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

function makeConfig(): WorkerConfig {
  return {
    instanceId: 'unit-s4-3-5',
    build: NN_BUILD,
    mode: 'full',
    logLevel: 'debug',
    hostOrigin: 'https://host.localtest.me:5443',
    memoryBudgetMb: 64,
  };
}

async function createUnitEnv() {
  const logger = Logger.create({ level: 'debug' });
  const volume = new MemoryVolume({ budgetBytes: 16 * 1024 * 1024, logger });
  const vfs = new SharedVFSController({ volume, logger, sizeMb: 64 });
  const bridge = new VfsBridge({ volume, logger, controller: vfs });
  const ref: { pm?: ProcessManager } = {};
  const sync = new SyncChannelController({
    logger,
    handlers: {
      ...createVfsSyncHandlers({ volume, controller: vfs }),
      'stdin-read-sync': (call, ctx) => ref.pm!.createSyncHandlers()['stdin-read-sync']!(call, ctx),
    },
  });
  const pool = new WorkerPool({
    size: 2,
    logger,
    bridge,
    init: { config: makeConfig(), vfsSab: vfs.sab, syncSab: sync.sab },
    createWorker: () => createInProcessWorker().worker,
  });
  await pool.ready;
  const pm = new ProcessManager({
    builtinCommands: TEST_TARGET_NAMES,
    volume,
    pool,
    logger,
    bridge,
    vfsController: vfs,
    syncChannel: sync,
  });
  ref.pm = pm;
  return { logger, volume, pool, pm, sync };
}

describe('S4.3 & S4.5 unit coverage (signals, stdin-read-sync, protocol guards, crash reports)', () => {
  it('handles SIGINT (interruptFlag = 2), SIGWINCH, killGroup, and stdin-read-sync', async () => {
    const { pm } = await createUnitEnv();

    const proc = ProcessHandle.from(await pm.spawn('__test-signal', ['handle', 'SIGINT', 'ignore']));
    const iter = proc.output.lines()[Symbol.asyncIterator]();
    expect((await iter.next()).value).toBe('ready');

    // SIGWINCH via kill(pid, 'SIGWINCH') and resize(cols, rows)
    proc.resize(100, 35);
    expect((await iter.next()).value).toBe('resize:100x35');
    expect(pm.kill(proc.pid, 'SIGWINCH')).toBe(true);
    expect((await iter.next()).value).toBe('resize:100x35');

    // stdin-read-sync buffered + waited + EOF paths
    const syncStdin = pm.createSyncHandlers()['stdin-read-sync']!;
    const writer = proc.stdin.getWriter();
    await writer.write(enc('abcdef'));
    const slice1 = (await syncStdin({ kind: 'stdin-read-sync', maxBytes: 3 }, { pid: proc.pid })) as Uint8Array;
    const slice2 = (await syncStdin({ kind: 'stdin-read-sync', maxBytes: 10 }, { pid: proc.pid })) as Uint8Array;
    expect(dec(slice1)).toBe('abc');
    expect(dec(slice2)).toBe('def');

    // Pending waiter resolved when next stdin chunk arrives
    const waitedP = syncStdin({ kind: 'stdin-read-sync', maxBytes: 4 }, { pid: proc.pid }) as Promise<Uint8Array>;
    await writer.write(enc('xy'));
    expect(dec(await waitedP)).toBe('xy');

    // SIGINT sets ProcessControl.interruptFlag = 2
    proc.kill('SIGINT');
    expect(Atomics.load(pm.get(proc.pid)!.control, PC.INTERRUPT)).toBe(2);
    expect((await iter.next()).value).toBe('handled:SIGINT');

    await writer.close();
    const eofSlice = (await syncStdin({ kind: 'stdin-read-sync', maxBytes: 4 }, { pid: proc.pid })) as Uint8Array;
    expect(eofSlice.byteLength).toBe(0);
    expect(await proc.exit).toBe(0);
    pm.dispose();
  });

  it('rejects mismatched pid, drops malformed messages, and captures 200-line CrashReports on crash/onerror', async () => {
    const { pm, logger, pool } = await createUnitEnv();

    // 1. Mismatched pid kills worker
    const victim = ProcessHandle.from(await pm.spawn('__test-sleep', ['10000']));
    pm.onWorkerMessage(victim.pid, { type: 'stdout', pid: victim.pid + 77, data: new Uint8Array([1]) });
    expect(await victim.exit).toBe(137);
    expect(pm.get(victim.pid)?.status).toBe('killed');

    // 2. Malformed, unexpected `ready`, and unknown `type` are dropped safely
    const alive = ProcessHandle.from(await pm.spawn('__test-sleep', ['10000']));
    pm.onWorkerMessage(alive.pid, { type: 'ready', workerId: 'w-fake', build: NN_BUILD });
    pm.onWorkerMessage(alive.pid, { type: 'made-up', pid: alive.pid });
    pm.onWorkerMessage(alive.pid, 'not-an-object');
    expect(pm.get(alive.pid)?.status).not.toBe('killed');
    alive.kill('SIGKILL');
    await alive.exit;

    // 3. Crash frame + worker.onerror handler both store CrashReports with last 200 log entries
    for (let i = 0; i < 230; i++) logger.info(`pre-crash-log-${i}`);
    const crashing = ProcessHandle.from(await pm.spawn('__test-crash', ['sync', '5', '/project/bad.ts']));
    expect(await crashing.exit).toBe(1);
    expect(pm.get(crashing.pid)?.status).toBe('crashed');
    expect(pm.crashReports()).toHaveLength(1);
    expect(pm.crashReports()[0]?.logs).toHaveLength(CRASH_REPORT_LOG_LINES);
    expect(pm.crashReports()[0]?.error.code).toBe('ERR_WORKER_CRASHED');

    // Simulated worker.onerror event
    const errProc = ProcessHandle.from(await pm.spawn('__test-sleep', ['10000']));
    const rec = pm.get(errProc.pid)!;
    rec.worker.onerror?.({ message: 'simulated OOM', preventDefault() {} } as unknown as ErrorEvent);
    expect(await errProc.exit).toBe(1);
    expect(rec.status).toBe('crashed');
    expect(pm.crashReports()).toHaveLength(2);

    await pool.waitForRefill();
    expect(pool.warmCount).toBe(2);
    pm.dispose();
  });
});
