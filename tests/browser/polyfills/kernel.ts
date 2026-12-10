/**
 * Shared setup for the Phase 6 browser suites.
 *
 * These suites run guest code in a **real** worker through a real `ProcessManager`, because the
 * polyfills that matter here (`fs` over `SharedVFSReader`, `crypto`, `zlib`, `child_process`) only
 * behave correctly when they have a kernel to talk to (15 §1: unit tests cover logic, browser tests
 * cover the platform).
 */
import { ProcessHandle } from '../../../src/sdk/process-handle';
import { NN_BUILD } from '../../../src/shared/build-info';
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

function makeConfig(isolated: boolean, instanceId: string): WorkerConfig {
  const config: WorkerConfig = {
    instanceId,
    build: NN_BUILD,
    mode: isolated ? 'full' : 'degraded',
    logLevel: 'debug',
    hostOrigin: 'https://host.localtest.me:5443',
    memoryBudgetMb: 64,
  };
  return config;
}

/** A live kernel for a browser test: volume, optional SharedVFS, pool and `ProcessManager`. */
export interface BrowserKernel {
  pm: ProcessManager;
  volume: MemoryVolume;
  /** Spawns `node -e <code>` and resolves with stdout, the exit code and stderr. */
  run(code: string): Promise<{ stdout: string; stderr: string; code: number }>;
  dispose(): void;
}

/**
 * Boots a kernel.
 *
 * `isolated` comes from the vitest project: the `browser` project serves COOP/COEP (full mode, with
 * `SharedArrayBuffer`), the `browser-degraded` project does not (degraded mode, 05 §11).
 */
export async function bootKernel(isolated: boolean, instanceId = 'test-s6'): Promise<BrowserKernel> {
  const logger = Logger.create({ level: 'error' });
  const volume = new MemoryVolume({ budgetBytes: 32 * 1024 * 1024, logger });
  const vfs = isolated ? new SharedVFSController({ volume, logger, sizeMb: 64 }) : undefined;
  const bridge = new VfsBridge({ volume, logger, controller: vfs });
  const sync = isolated ? new SyncChannelController({ logger, handlers: createVfsSyncHandlers({ volume, controller: vfs }) }) : undefined;

  const pool = new WorkerPool({
    size: 2,
    logger,
    volume,
    bridge,
    createWorker: createModuleWorker,
    init: { config: makeConfig(isolated, instanceId), ...(vfs ? { vfsSab: vfs.sab } : {}), ...(sync ? { syncSab: sync.sab } : {}) },
  });
  await pool.ready;

  // Seeded through the volume before any process runs: the workers mirror it at `init`.
  const pm = new ProcessManager({
    volume,
    pool,
    logger,
    bridge,
    ...(vfs ? { vfsController: vfs } : {}),
    ...(sync ? { syncChannel: sync } : {}),
  });
  // `fd-*`, `watch-*` and `spawn-sync` live on the ProcessManager, so its handlers are merged into
  // the single channel the workers see.
  sync?.mergeHandlers(pm.createSyncHandlers());

  return {
    pm,
    volume,
    async run(code: string) {
      const node = ProcessHandle.from(await pm.spawn('node', ['-e', code]));
      const stdout = await node.output.text();
      const code0 = await node.exit;
      return { stdout, stderr: '', code: code0 };
    },
    dispose() {
      pm.dispose();
    },
  };
}

/** Splits a multi-line stdout into trimmed lines. */
export function lines(stdout: string): string[] {
  return stdout.replace(/\n$/, '').split('\n');
}
