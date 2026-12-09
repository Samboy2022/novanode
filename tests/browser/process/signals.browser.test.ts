import { TEST_TARGET_NAMES } from '../../support/test-targets';
import { afterEach, describe, expect, inject, it } from 'vitest';
import { ProcessHandle } from '../../../src/sdk/process-handle';
import { NN_BUILD } from '../../../src/shared/build-info';
import { SIGINT_ESCALATE_MS, SIGTERM_GRACE_MS } from '../../../src/shared/constants';
import { Logger } from '../../../src/shared/logger';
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
    instanceId: 'test-s4-3',
    build: NN_BUILD,
    mode: isolated ? 'full' : 'degraded',
    logLevel: 'debug',
    hostOrigin: 'https://host.localtest.me:5443',
    memoryBudgetMb: 64,
  };
}

/** Reads lines from `proc.output.lines()` using an async iterator so tests can await individual lines. */
function lineReader(proc: ProcessHandle) {
  const iter = proc.output.lines()[Symbol.asyncIterator]();
  return {
    async nextLine(): Promise<string> {
      const r = await iter.next();
      return r.done ? '' : r.value;
    },
  };
}

describe('S4.3 Signals and kill semantics', () => {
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
      ? new SyncChannelController({
          logger,
          handlers: {
            ...createVfsSyncHandlers({ volume, controller: vfs }),
            // Long-running blocking spawn-sync target to verify SIGINT interruption (AC4).
            'spawn-sync': () => new Promise((r) => setTimeout(() => r({ status: 0, signal: null }), 30_000)),
          },
        })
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
    return { pm };
  }

  it('AC1: SIGINT with no listener exits 130; with a listener runs the listener and continues', async () => {
    const { pm } = await setup();

    // No SIGINT listener → exits 130.
    const unhandled = ProcessHandle.from(await pm.spawn('__test-signal', ['none']));
    const r1 = lineReader(unhandled);
    expect(await r1.nextLine()).toBe('ready');
    unhandled.kill('SIGINT');
    expect(await unhandled.exit).toBe(130);
    expect(pm.get(unhandled.pid)?.signal).toBe('SIGINT');

    // With SIGINT listener → listener runs and process stays alive until stdin closes.
    const handled = ProcessHandle.from(await pm.spawn('__test-signal', ['handle', 'SIGINT', 'ignore']));
    const r2 = lineReader(handled);
    expect(await r2.nextLine()).toBe('ready');
    handled.kill('SIGINT');
    expect(await r2.nextLine()).toBe('handled:SIGINT');
    expect(pm.get(handled.pid)?.status).toBe('running');

    // Also verify SIGWINCH via resize updates stdout columns/rows and emits 'resize'.
    handled.resize(140, 50);
    expect(await r2.nextLine()).toBe('resize:140x50');

    await handled.stdin.close();
    expect(await handled.exit).toBe(0);
  });

  it('AC2: SIGKILL terminates within 100 ms with exit 137 and status "killed"', async () => {
    const { pm } = await setup();
    const proc = ProcessHandle.from(await pm.spawn('__test-loop', []));
    const reader = lineReader(proc);
    expect(await reader.nextLine()).toBe('looping');

    const t0 = performance.now();
    proc.kill('SIGKILL');
    const code = await proc.exit;
    const elapsedMs = performance.now() - t0;

    expect(code).toBe(137);
    expect(elapsedMs).toBeLessThan(100);
    expect(pm.get(proc.pid)?.status).toBe('killed');
    expect(pm.get(proc.pid)?.signal).toBe('SIGKILL');
  });

  it('AC3: a busy loop receiving SIGINT is SIGKILLed after 3 s by terminal escalation', async () => {
    const { pm } = await setup();
    const proc = ProcessHandle.from(await pm.spawn('__test-loop', []));
    const reader = lineReader(proc);
    expect(await reader.nextLine()).toBe('looping');

    const t0 = performance.now();
    pm.kill(proc.pid, 'SIGINT', { escalateAfterMs: SIGINT_ESCALATE_MS });
    const code = await proc.exit;
    const elapsedMs = performance.now() - t0;

    expect(code).toBe(137);
    expect(pm.get(proc.pid)?.status).toBe('killed');
    expect(elapsedMs).toBeGreaterThanOrEqual(2850);
    expect(elapsedMs).toBeLessThan(4500);
  }, 15_000);

  it.runIf(isolated)('AC4: SIGINT interrupts a blocking execSync via ProcessControl interruptFlag = 2', async () => {
    const { pm } = await setup();
    const proc = ProcessHandle.from(await pm.spawn('__test-sync', ['sleep', '30']));
    const reader = lineReader(proc);
    expect(await reader.nextLine()).toBe('blocking');

    const t0 = performance.now();
    proc.kill('SIGINT');
    expect(await reader.nextLine()).toBe('interrupted:EINTR');
    const code = await proc.exit;
    const elapsedMs = performance.now() - t0;

    expect(code).toBe(130);
    expect(elapsedMs).toBeLessThan(500);
  });

  it('SIGTERM (143 / 2 s force escalation), SIGHUP (129), and killGroup process groups', async () => {
    const { pm } = await setup();

    // Unhandled SIGTERM → 143; unhandled SIGHUP → 129.
    const termProc = ProcessHandle.from(await pm.spawn('__test-signal', ['none']));
    expect(await lineReader(termProc).nextLine()).toBe('ready');
    termProc.kill('SIGTERM');
    expect(await termProc.exit).toBe(143);

    const hupProc = ProcessHandle.from(await pm.spawn('__test-signal', ['none']));
    expect(await lineReader(hupProc).nextLine()).toBe('ready');
    hupProc.kill('SIGHUP');
    expect(await hupProc.exit).toBe(129);

    // SIGTERM with force escalates after 2 s when a listener ignores SIGTERM.
    const stubborn = ProcessHandle.from(await pm.spawn('__test-signal', ['handle', 'SIGTERM', 'ignore']));
    const stubbornLines = lineReader(stubborn);
    expect(await stubbornLines.nextLine()).toBe('ready');
    const t0 = performance.now();
    stubborn.kill('SIGTERM', { force: true });
    expect(await stubbornLines.nextLine()).toBe('handled:SIGTERM');
    expect(await stubborn.exit).toBe(137);
    expect(pm.get(stubborn.pid)?.status).toBe('killed');
    expect(performance.now() - t0).toBeGreaterThanOrEqual(SIGTERM_GRACE_MS - 150);

    // Process groups: foreground pipeline shares pgid, background job has its own pgid.
    const leader = ProcessHandle.from(await pm.spawn('__test-signal', ['none'], { newGroup: true }));
    const member = ProcessHandle.from(await pm.spawn('__test-signal', ['none'], { ppid: leader.pid }));
    const otherGroup = ProcessHandle.from(await pm.spawn('__test-signal', ['none'], { newGroup: true }));
    expect(await lineReader(leader).nextLine()).toBe('ready');
    expect(await lineReader(member).nextLine()).toBe('ready');
    expect(await lineReader(otherGroup).nextLine()).toBe('ready');

    expect(pm.get(member.pid)?.pgid).toBe(leader.pid);
    expect(pm.get(otherGroup.pid)?.pgid).toBe(otherGroup.pid);

    expect(pm.killGroup(leader.pid, 'SIGINT')).toBe(2);
    expect(await leader.exit).toBe(130);
    expect(await member.exit).toBe(130);
    expect(pm.get(otherGroup.pid)?.status).toBe('running');

    otherGroup.kill('SIGKILL');
    expect(await otherGroup.exit).toBe(137);
  }, 15_000);
});
