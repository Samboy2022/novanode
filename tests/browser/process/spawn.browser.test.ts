import { TEST_TARGET_NAMES } from '../../support/test-targets';
import { afterEach, describe, expect, inject, it } from 'vitest';
import { ProcessHandle } from '../../../src/sdk/process-handle';
import { NN_BUILD } from '../../../src/shared/build-info';
import { SYSTEM_ERRORS } from '../../../src/shared/errors';
import { Logger } from '../../../src/shared/logger';
import type { WorkerConfig, WorkerToKernel } from '../../../src/shared/protocol';
import { KernelPipe, pipeProcesses } from '../../../src/threading/kernel-pipe';
import { ProcessManager, type ProcessExitEvent, type ProcessStartEvent } from '../../../src/threading/process-manager';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SyncChannelController } from '../../../src/threading/sync-channel';
import { VfsBridge, createVfsSyncHandlers } from '../../../src/threading/vfs-bridge';
import { WorkerPool } from '../../../src/threading/worker-pool';
import { MemoryVolume } from '../../../src/vfs/memory-volume';

const enc = (s: string) => new TextEncoder().encode(s);
const createModuleWorker = () =>
  new Worker(new URL('../../support/test-kernel.worker.ts', import.meta.url), { type: 'module' });

function makeConfig(isolated: boolean): WorkerConfig {
  return {
    instanceId: 'test-s4-2',
    build: NN_BUILD,
    mode: isolated ? 'full' : 'degraded',
    logLevel: 'debug',
    hostOrigin: 'https://host.localtest.me:5443',
    memoryBudgetMb: 64,
  };
}

describe('S4.2 ProcessManager spawn, stdio and exit', () => {
  const isolated = inject('isolated');
  const managers: ProcessManager[] = [];

  afterEach(() => {
    while (managers.length > 0) managers.pop()?.dispose();
  });

  async function setup(opts: { maxProcesses?: number; poolSize?: number } = {}) {
    const logger = Logger.create({ level: 'debug' });
    const volume = new MemoryVolume({ budgetBytes: 32 * 1024 * 1024, logger });
    const vfs = isolated ? new SharedVFSController({ volume, logger, sizeMb: 64 }) : undefined;
    const bridge = new VfsBridge({ volume, logger, controller: vfs });
    const sync = isolated
      ? new SyncChannelController({ logger, handlers: createVfsSyncHandlers({ volume, controller: vfs }) })
      : undefined;
    const pool = new WorkerPool({
      size: opts.poolSize ?? 2,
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
      maxProcesses: opts.maxProcesses,
    });
    managers.push(pm);
    return { logger, volume, pool, pm };
  }

  it('AC1: node -e prints and exits 0 (re-verified in Phase 5) & ProcessHandle helpers (.text, .lines, stdin)', async () => {
    const { pm } = await setup();

    const node = ProcessHandle.from(await pm.spawn('node', ['-e', 'console.log(1)']));
    expect(await node.output.text()).toBe('1\n');
    expect(await node.exit).toBe(0);

    const p1 = ProcessHandle.from(await pm.spawn('__test-echo', ['1']));
    expect(p1).toBeInstanceOf(ProcessHandle);
    expect(await p1.output.text()).toBe('1\n');
    expect(await p1.exit).toBe(0);

    // .lines() helper + stdin WritableStream → stdout ReadableStream round-trip via __test-cat
    const cat = ProcessHandle.from(await pm.spawn('__test-cat', []));
    const writer = cat.stdin.getWriter();
    await writer.write(enc('alpha\nbeta\n'));
    await writer.write(enc('gamma'));
    await writer.close();

    const lines: string[] = [];
    for await (const line of cat.output.lines()) lines.push(line);
    expect(lines).toEqual(['alpha', 'beta', 'gamma']);
    expect(await cat.exit).toBe(0);
  });

  it('AC2: PIDs start at 100 and increase monotonically without reuse; SDK spawns have ppid = 1', async () => {
    const { pm } = await setup();
    const starts: ProcessStartEvent[] = [];
    const exits: ProcessExitEvent[] = [];
    pm.on('process-start', (e) => starts.push(e));
    pm.on('process-exit', (e) => exits.push(e));

    const p1 = await pm.spawn('__test-echo', ['first']);
    expect(p1.pid).toBe(100);
    expect(pm.get(p1.pid)?.ppid).toBe(1);
    expect(await p1.exit).toBe(0);

    const p2 = await pm.spawn('__test-echo', ['second']);
    const p3 = await pm.spawn('__test-env', []);
    expect(p2.pid).toBe(101);
    expect(p3.pid).toBe(102);

    const envJson = JSON.parse((await p3.output.text()).trim());
    expect(envJson.pid).toBe(102);
    expect(envJson.ppid).toBe(1);
    expect(envJson.cwd).toBe('/project');
    expect(envJson.env).toMatchObject({
      HOME: '/home/user',
      SHELL: '/bin/sh',
      TERM: 'xterm-256color',
      USER: 'user',
      NOVANODE: '1',
    });
    expect(envJson.env.NODE_ENV).toBeUndefined();

    expect(await p2.exit).toBe(0);
    expect(await p3.exit).toBe(0);
    expect(starts.map((s) => s.pid)).toEqual([100, 101, 102]);
    expect(exits.map((e) => e.pid)).toEqual(expect.arrayContaining([100, 101, 102]));
  });

  it('AC3: unknown command exits 127 with "sh: foo: command not found" on stderr', async () => {
    const { pm } = await setup();
    const proc = await pm.spawn('foo', ['--bar']);
    expect(proc.pid).toBe(100);

    const stderrChunks: Uint8Array[] = [];
    const reader = proc.stderr.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      stderrChunks.push(value);
    }
    const stderrText = new TextDecoder().decode(
      stderrChunks.reduce((acc, c) => {
        const next = new Uint8Array(acc.length + c.length);
        next.set(acc, 0);
        next.set(c, acc.length);
        return next;
      }, new Uint8Array(0)),
    );
    expect(stderrText).toBe('sh: foo: command not found\n');
    expect(await proc.exit).toBe(127);
    expect(pm.get(proc.pid)?.status).toBe('exited');
  });

  it('AC4: more than 32 concurrent processes throws ERR_PROCESS_LIMIT (EAGAIN)', async () => {
    const { pm } = await setup({ maxProcesses: 4, poolSize: 2 }); // verify with configurable max, plus default=32 check
    expect(pm.maxProcesses).toBe(4);

    const procs = await Promise.all(Array.from({ length: 4 }, () => pm.spawn('__test-sleep', ['10000'])));
    expect(pm.activeCount).toBe(4);

    let thrown: unknown;
    try {
      await pm.spawn('__test-echo', ['too-many']);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toMatchObject({
      code: 'ERR_PROCESS_LIMIT',
      errno: SYSTEM_ERRORS.EAGAIN.errno,
      hint: 'Stop unused processes.',
    });

    for (const p of procs) p.kill('SIGKILL');
    await Promise.all(procs.map((p) => p.exit));
    expect(pm.activeCount).toBe(0);

    // Default limit is 32 (FR-4.9).
    const { pm: defaultPm } = await setup({ poolSize: 0 });
    expect(defaultPm.maxProcesses).toBe(32);
  });

  it('AC5: stdout batching sends at most one frame per 4 ms or 32 KiB', async () => {
    const { pm } = await setup();
    let stdoutFrames = 0;
    let totalBytes = 0;
    pm.onWorkerFrame = (_pid, msg: WorkerToKernel) => {
      if (msg.type === 'stdout') {
        stdoutFrames++;
        totalBytes += msg.data.byteLength;
      }
    };

    // 80 synchronous writes × 100 bytes = 8,000 bytes (< 32 KiB, within one tick) → 1 batched frame.
    const small = await pm.spawn('__test-burst', ['80', '100', 'hold', '15']);
    expect(await small.exit).toBe(0);
    expect(totalBytes).toBe(8000);
    expect(stdoutFrames).toBe(1);

    // 64 synchronous writes × 1,024 bytes = 65,536 bytes (2 × 32 KiB) → exactly 2 frames of 32 KiB.
    stdoutFrames = 0;
    totalBytes = 0;
    const large = await pm.spawn('__test-burst', ['64', '1024']);
    expect(await large.exit).toBe(0);
    expect(totalBytes).toBe(65_536);
    expect(stdoutFrames).toBe(2);
  });

  it('connects processes via KernelPipe with 64 KiB high-water backpressure', async () => {
    const pipe = new KernelPipe();
    expect(pipe.highWaterBytes).toBe(64 * 1024);

    const { pm } = await setup();
    const src = ProcessHandle.from(await pm.spawn('__test-echo', ['piped-through-kernel']));
    const dst = ProcessHandle.from(await pm.spawn('__test-cat', []));
    const piping = pipeProcesses(src, dst);

    expect(await dst.output.text()).toBe('piped-through-kernel\n');
    await piping;
    expect(await src.exit).toBe(0);
    expect(await dst.exit).toBe(0);
  });
});
