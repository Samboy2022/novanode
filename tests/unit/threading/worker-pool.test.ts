import { TEST_TARGETS } from '../../support/test-targets';
import { describe, expect, it } from 'vitest';
import { NN_BUILD } from '../../../src/shared/build-info';
import { Logger } from '../../../src/shared/logger';
import type { KernelToWorker, WorkerConfig, WorkerToKernel } from '../../../src/shared/protocol';
import { ProcessControl } from '../../../src/threading/process-control';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SyncChannelController } from '../../../src/threading/sync-channel';
import { VfsBridge, createVfsSyncHandlers } from '../../../src/threading/vfs-bridge';
import { WorkerKernel, type WorkerGlobalScopeLike } from '../../../src/threading/worker-kernel';
import { WorkerPool, type WorkerLike } from '../../../src/threading/worker-pool';
import { encodeSnapshot } from '../../../src/vfs/binary-snapshot';
import { MemoryVolume } from '../../../src/vfs/memory-volume';

const dec = (b: Uint8Array) => new TextDecoder().decode(b);

/** Pairs a `WorkerLike` handle on the kernel side with an in-memory `WorkerKernel` instance. */
export function createInProcessWorker(buildOverride?: string): { worker: WorkerLike; kernel: WorkerKernel; scope: WorkerGlobalScopeLike & Record<string, unknown>; terminated: () => boolean } {
  let dead = false;
  const scope: WorkerGlobalScopeLike & Record<string, unknown> = {
    onmessage: null,
    importScripts: () => {},
    fetch: async () => new Response('ok'),
    postMessage(msg: unknown) {
      if (dead) return;
      const cloned = msg;
      queueMicrotask(() => {
        if (!dead) worker.onmessage?.({ data: cloned } as MessageEvent);
      });
    },
  };
  const kernel = new WorkerKernel(scope, { build: buildOverride, targets: TEST_TARGETS });
  const worker: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(msg: KernelToWorker) {
      if (dead) return;
      queueMicrotask(() => {
        if (!dead) scope.onmessage?.({ data: msg } as MessageEvent);
      });
    },
    terminate() {
      dead = true;
      worker.onmessage = null;
      scope.onmessage = null;
    },
  };
  return { worker, kernel, scope, terminated: () => dead };
}

function makeConfig(mode: 'full' | 'degraded' = 'full'): WorkerConfig {
  return {
    instanceId: 'unit-s4-1',
    build: NN_BUILD,
    mode,
    logLevel: 'debug',
    hostOrigin: 'https://host.localtest.me:5443',
    memoryBudgetMb: 64,
  };
}

describe('S4.1 WorkerKernel and WorkerPool (unit, Node)', () => {
  it('validates poolSize range (0..4) and prewarms 2 workers by default', async () => {
    const logger = Logger.create({ level: 'debug' });
    expect(() => new WorkerPool({ size: -1, logger, init: { config: makeConfig() }, createWorker: () => createInProcessWorker().worker })).toThrow(RangeError);
    expect(() => new WorkerPool({ size: 5, logger, init: { config: makeConfig() }, createWorker: () => createInProcessWorker().worker })).toThrow(RangeError);

    const pool = new WorkerPool({
      logger,
      init: { config: makeConfig() },
      createWorker: () => createInProcessWorker().worker,
    });
    await pool.ready;
    expect(pool.warmCount).toBe(2);
    pool.dispose();
    expect(pool.warmCount).toBe(0);
  });

  it('rejects artifact build hash mismatch with ERR_ARTIFACT_MISMATCH', async () => {
    const logger = Logger.create({ level: 'debug' });
    const pool = new WorkerPool({
      size: 1,
      logger,
      init: { config: makeConfig() },
      createWorker: () => createInProcessWorker('wrong-build-hash').worker,
    });
    await expect(pool.ready).rejects.toMatchObject({ code: 'ERR_ARTIFACT_MISMATCH' });
    pool.dispose();
  });

  it('setupGlobals hides importScripts, installs console → stdout/stderr, process, Buffer, and egress fetch', async () => {
    const logger = Logger.create({ level: 'debug' });
    const volume = new MemoryVolume({ budgetBytes: 16 * 1024 * 1024, logger });
    const vfs = new SharedVFSController({ volume, logger, sizeMb: 64 });
    const sync = new SyncChannelController({ logger, handlers: createVfsSyncHandlers({ volume, controller: vfs }) });
    const control = new ProcessControl();
    const { worker, scope } = createInProcessWorker();

    const received: WorkerToKernel[] = [];
    let readyResolve!: () => void;
    let exitResolve!: (code: number) => void;
    const readyP = new Promise<void>((r) => (readyResolve = r));
    const exitP = new Promise<number>((r) => (exitResolve = r));

    worker.onmessage = (e: MessageEvent<WorkerToKernel>) => {
      received.push(e.data);
      if (e.data.type === 'ready') readyResolve();
      if (e.data.type === 'exit') exitResolve(e.data.code);
    };

    // Invalid message before init is dropped without throwing.
    worker.postMessage({ type: 'bogus' } as unknown as KernelToWorker);
    worker.postMessage({ type: 'init', config: makeConfig('full'), vfsSab: vfs.sab, syncSab: sync.sab, controlSab: control.sab });
    await readyP;

    expect(scope.importScripts).toBeUndefined();
    expect(scope.Buffer).toBeDefined();
    expect(scope.process).toBeDefined();

    // Egress fetch blocks hostOrigin with ERR_EGRESS_BLOCKED and allows cross-origin with credentials: 'omit'.
    const wrappedFetch = scope.fetch as typeof fetch;
    await expect(wrappedFetch('https://host.localtest.me:5443/api/me')).rejects.toMatchObject({ code: 'ERR_EGRESS_BLOCKED' });
    const okRes = await wrappedFetch('https://registry.npmjs.org/is-number');
    expect(await okRes.text()).toBe('ok');

    // Run __test-env to inspect process globals inside the worker.
    worker.postMessage({
      type: 'exec',
      pid: 100,
      ppid: 1,
      pgid: 100,
      command: { kind: 'builtin', entry: '__test-env' },
      args: ['--flag'],
      cwd: '/project',
      env: { HOME: '/home/user', NOVANODE: '1' },
      isShell: false,
      persistent: false,
      isWorkerThread: false,
      terminal: { cols: 132, rows: 43 },
    });
    expect(await exitP).toBe(0);

    const out = received
      .filter((m): m is Extract<WorkerToKernel, { type: 'stdout' | 'stderr' }> => m.type === 'stdout')
      .map((m) => dec(m.data))
      .join('');
    const parsed = JSON.parse(out.trim());
    expect(parsed).toMatchObject({
      pid: 100,
      ppid: 1,
      cwd: '/project',
      isTTY: true,
      cols: 132,
      rows: 43,
      hasImportScripts: false,
    });
  });

  it('supports degraded-mode snapshot attachment and idle worker vfs-remap-ack', async () => {
    const logger = Logger.create({ level: 'debug' });
    const volume = new MemoryVolume({ budgetBytes: 16 * 1024 * 1024, logger });
    volume.apply({ op: 'write', path: '/project/hello.txt', data: new TextEncoder().encode('from-snap') });

    // Idle pool worker forwards vfs-remap-ack (pid 0) to VfsBridge.
    const vfs = new SharedVFSController({ volume, logger, sizeMb: 64 });
    const bridge = new VfsBridge({ volume, logger, controller: vfs });
    const pool = new WorkerPool({
      size: 1,
      logger,
      bridge,
      init: { config: makeConfig('full'), vfsSab: vfs.sab },
      createWorker: () => createInProcessWorker().worker,
    });
    await pool.ready;
    await vfs.compact();
    pool.dispose();
    bridge.dispose();

    // Degraded worker attaches snapshot on exec.
    const { worker, kernel } = createInProcessWorker();
    const snap = encodeSnapshot(volume, { exclude: ['node_modules'] });
    let readyResolve!: () => void;
    let exitResolve!: () => void;
    const readyP = new Promise<void>((r) => (readyResolve = r));
    const exitP = new Promise<void>((r) => (exitResolve = r));
    worker.onmessage = (e: MessageEvent<WorkerToKernel>) => {
      if (e.data.type === 'ready') readyResolve();
      if (e.data.type === 'exit') exitResolve();
    };
    worker.postMessage({ type: 'init', config: makeConfig('degraded') });
    await readyP;
    worker.postMessage({
      type: 'exec',
      pid: 101,
      ppid: 1,
      pgid: 101,
      command: { kind: 'builtin', entry: '__test-echo' },
      args: ['degraded'],
      cwd: '/project',
      env: { NOVANODE: '1' },
      isShell: false,
      persistent: false,
      isWorkerThread: false,
      snapshot: snap,
    });
    await exitP;
    expect(dec(kernel.vfs!.readFile('/project/hello.txt'))).toBe('from-snap');
  });
});
