import { TEST_TARGET_NAMES } from '../../support/test-targets';
import { afterEach, describe, expect, inject, it } from 'vitest';
import { ProcessHandle } from '../../../src/sdk/process-handle';
import { NN_BUILD } from '../../../src/shared/build-info';
import { CRASH_REPORT_LOG_LINES } from '../../../src/shared/constants';
import { Logger, type CrashReport } from '../../../src/shared/logger';
import type { WorkerConfig } from '../../../src/shared/protocol';
import { ProcessManager } from '../../../src/threading/process-manager';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SyncChannelController } from '../../../src/threading/sync-channel';
import { VfsBridge, createVfsSyncHandlers } from '../../../src/threading/vfs-bridge';
import { WorkerPool } from '../../../src/threading/worker-pool';
import { MemoryVolume } from '../../../src/vfs/memory-volume';

const createModuleWorker = () =>
  new Worker(new URL('../../support/test-kernel.worker.ts', import.meta.url), { type: 'module' });

function makeConfig(isolated: boolean): WorkerConfig {
  return {
    instanceId: 'test-s4-5',
    build: NN_BUILD,
    mode: isolated ? 'full' : 'degraded',
    logLevel: 'debug',
    hostOrigin: 'https://host.localtest.me:5443',
    memoryBudgetMb: 64,
  };
}

/** Deterministic PRNG (xorshift32) so the 10,000-message fuzz run is reproducible. */
function makeRng(seed = 0x5eed_c0de) {
  let state = seed | 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

const KNOWN_TYPES = [
  'ready',
  'started',
  'stdout',
  'stderr',
  'exit',
  'shell-done',
  'raw-mode',
  'sync-call',
  'vfs-remap-ack',
  'async-call',
  'server-listen',
  'server-close',
  'http-response-head',
  'http-response-chunk',
  'http-response-end',
  'ws-accept',
  'ws-send',
  'ws-close',
  'spawn-child',
  'child-stdin',
  'child-kill',
  'spawn-thread',
  'npm-install',
  'log',
  'crash',
  'unknown-type',
  '__proto__',
];

/** Generates malformed, adversarial, or type-confused messages without triggering valid exit/crash on `boundPid`. */
function randomFuzzMessage(rng: () => number, boundPid: number, index: number): unknown {
  const kind = index % 12;
  switch (kind) {
    case 0:
      return null;
    case 1:
      return undefined;
    case 2:
      return rng() < 0.5 ? index : 'raw-string-frame';
    case 3:
      return [boundPid, 'array-frame', { nested: true }];
    case 4: {
      // Prototype pollution attempt via own `__proto__` property.
      const poisoned: Record<string, unknown> = { type: 'stdout', pid: boundPid, data: new Uint8Array([1]) };
      Object.defineProperty(poisoned, '__proto__', { value: { polluted: true }, enumerable: true });
      return poisoned;
    }
    case 5:
      return { type: 'unknown-' + index, pid: boundPid, extra: 123 };
    case 6: {
      const t = KNOWN_TYPES[Math.floor(rng() * KNOWN_TYPES.length)]!;
      // Wrong field types or unknown extra keys on known message types.
      return { type: t, pid: boundPid, bogusField: 'rejected', data: 'not-uint8array', code: 'not-a-number' };
    }
    case 7:
      // Constructor / prototype own-key injection at depth.
      return {
        type: 'log',
        pid: boundPid,
        level: 'info',
        msg: 'nested',
        data: { constructor: { evil: 1 }, prototype: { evil: 2 } },
      };
    case 8: {
      // Circular object graph.
      const circ: Record<string, unknown> = { type: 'log', pid: boundPid, level: 'warn', msg: 'loop' };
      circ.data = circ;
      return circ;
    }
    case 9:
      // Non-plain object instance.
      return new Date();
    case 10:
      // Oversized header pairs (> 256 cap).
      return {
        type: 'http-response-head',
        pid: boundPid,
        reqId: 'r1',
        status: 200,
        statusText: 'OK',
        headers: Array.from({ length: 300 }, (_, i) => [`x-${i}`, 'v']),
      };
    default:
      // Missing required fields on known type.
      return { type: KNOWN_TYPES[index % KNOWN_TYPES.length] };
  }
}

describe('S4.5 Protocol validation and crash handling', () => {
  const isolated = inject('isolated');
  const managers: ProcessManager[] = [];

  afterEach(() => {
    while (managers.length > 0) managers.pop()?.dispose();
  });

  async function setup() {
    const logger = Logger.create({ level: 'debug' });
    const volume = new MemoryVolume({ budgetBytes: 32 * 1024 * 1024, logger });
    const vfs = isolated ? new SharedVFSController({ volume, logger, sizeMb: 64 }) : undefined;
    const bridge = new VfsBridge({ volume, logger, controller: vfs });
    const sync = isolated
      ? new SyncChannelController({ logger, handlers: createVfsSyncHandlers({ volume, controller: vfs }) })
      : undefined;
    const pool = new WorkerPool({
      size: 2,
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
    managers.push(pm);
    return { logger, pool, pm };
  }

  it('AC1: a message with a mismatched pid kills the sending worker and logs protocol-violation', async () => {
    const { pm, logger } = await setup();
    const proc = ProcessHandle.from(await pm.spawn('__test-spoof', ['9999']));

    const code = await proc.exit;
    expect(code).toBe(137);
    expect(pm.get(proc.pid)?.status).toBe('killed');

    const violations = logger.entries().filter((e) => e.msg.includes('protocol-violation'));
    expect(violations.length).toBeGreaterThanOrEqual(1);
    expect(violations[0]?.pid).toBe(proc.pid);
  });

  it('AC2: 10,000 random/adversarial messages do not throw or crash the kernel', async () => {
    const { pm, logger } = await setup();
    const running = ProcessHandle.from(await pm.spawn('__test-sleep', ['15000']));
    const rng = makeRng(0x2026_1209);

    // 9,950 malformed/unknown/poisoned frames on `running.pid` + 50 frames targeting non-existent PIDs.
    for (let i = 0; i < 10_000; i++) {
      const targetPid = i % 200 === 199 ? 99_999 : running.pid;
      expect(() => pm.onWorkerMessage(targetPid, randomFuzzMessage(rng, running.pid, i))).not.toThrow();
    }

    // Prototype was never polluted and the live process + kernel remain healthy.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(pm.get(running.pid)?.status).not.toBe('crashed');
    expect(logger.entries().some((e) => e.msg.includes('protocol-violation'))).toBe(true);

    running.kill('SIGKILL');
    expect(await running.exit).toBe(137);

    // Kernel cleanly spawns a fresh process right after the fuzz storm.
    const check = ProcessHandle.from(await pm.spawn('__test-echo', ['kernel-alive']));
    expect(await check.output.text()).toBe('kernel-alive\n');
    expect(await check.exit).toBe(0);
  });

  it('AC3: worker onerror and crash frames produce status "crashed", exit 1, a 200-line CrashReport, and refill the pool', async () => {
    const { pm, pool } = await setup();
    const reports: CrashReport[] = [];
    pm.on('process-crash', (r) => reports.push(r));

    // 1. Real uncaught browser worker `onerror` after logging 240 entries (> 200 ring slice).
    const asyncCrash = ProcessHandle.from(
      await pm.spawn('__test-crash', ['onerror', '240', '/project/async-boom.js']),
    );
    expect(await asyncCrash.exit).toBe(1);
    expect(pm.get(asyncCrash.pid)?.status).toBe('crashed');

    expect(reports).toHaveLength(1);
    const r1 = reports[0]!;
    expect(r1.pid).toBe(asyncCrash.pid);
    expect(r1.command).toBe('__test-crash');
    expect(r1.error.code).toBe('ERR_WORKER_CRASHED');
    expect(r1.error.hint).toBe('See runtime.diagnostics() for the crash report.');
    expect(r1.logs).toHaveLength(CRASH_REPORT_LOG_LINES); // exact 200 log lines (FR-14.3)

    // 2. Structured `crash` frame carrying `recentModules` and activeModule.
    const syncCrash = ProcessHandle.from(
      await pm.spawn('__test-crash', ['sync', '10', '/project/sync-boom.ts']),
    );
    expect(await syncCrash.exit).toBe(1);
    expect(pm.get(syncCrash.pid)?.status).toBe('crashed');

    expect(pm.crashReports()).toHaveLength(2);
    const r2 = pm.crashReports()[1]!;
    expect(r2.recentModules).toEqual(['/project/entry.js', '/project/sync-boom.ts']);
    expect(r2.error.details?.activeModule).toBe('/project/sync-boom.ts');

    // Pool recovers and refills back to 2 warm workers (NFR-4).
    await pool.waitForRefill();
    expect(pool.warmCount).toBe(2);
    const survivor = ProcessHandle.from(await pm.spawn('__test-echo', ['recovered']));
    expect(await survivor.output.text()).toBe('recovered\n');
    expect(await survivor.exit).toBe(0);
  });
});
