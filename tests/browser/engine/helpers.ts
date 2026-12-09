/**
 * Browser helpers for script-engine suites: a full kernel stack (MemoryVolume, SharedVFS in full
 * mode, SyncChannel, WorkerPool with the production worker kernel) and a `run()` that spawns a
 * process and collects its output.
 */
import { NN_BUILD } from '../../../src/shared/build-info';
import { Logger } from '../../../src/shared/logger';
import { posix } from '../../../src/shared/path';
import type { WorkerConfig } from '../../../src/shared/protocol';
import { ProcessManager } from '../../../src/threading/process-manager';
import type { SpawnOptions } from '../../../src/threading/process-types';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SyncChannelController } from '../../../src/threading/sync-channel';
import { VfsBridge, createVfsSyncHandlers } from '../../../src/threading/vfs-bridge';
import { WorkerPool } from '../../../src/threading/worker-pool';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { TEST_TARGET_NAMES } from '../../support/test-targets';

const enc = (s: string) => new TextEncoder().encode(s);

/**
 * JavaScriptCore ignores `//# sourceURL` for eval'd code, so `Error.stack` frames of guest modules
 * have no file/line in WebKit (BUILD-PLAN §19). Location assertions are skipped there.
 */
export const isJsc = /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Firefox/.test(navigator.userAgent);

/** Output of one finished process. */
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

/** A kernel with files, plus helpers to run commands. */
export interface NodeEnv {
  pm: ProcessManager;
  volume: MemoryVolume;
  write(files: Record<string, string>): void;
  run(command: string, args?: string[], opts?: SpawnOptions & { stdin?: string }): Promise<RunResult>;
  dispose(): void;
}

/** Creates the stack in full (`isolated`) or degraded mode and writes `files`. */
export async function nodeEnv(isolated: boolean, files: Record<string, string> = {}): Promise<NodeEnv> {
  const logger = Logger.create({ level: 'warn' });
  const volume = new MemoryVolume({ budgetBytes: 64 * 1024 * 1024, logger });
  const vfs = isolated ? new SharedVFSController({ volume, logger, sizeMb: 64 }) : undefined;
  const bridge = new VfsBridge({ volume, logger, controller: vfs });
  const sync = isolated ? new SyncChannelController({ logger, handlers: createVfsSyncHandlers({ volume, controller: vfs }) }) : undefined;
  const config: WorkerConfig = {
    instanceId: 'test-engine',
    build: NN_BUILD,
    mode: isolated ? 'full' : 'degraded',
    logLevel: 'warn',
    hostOrigin: 'https://host.localtest.me:5443',
    memoryBudgetMb: 64,
  };
  const pool = new WorkerPool({
    size: 2,
    logger,
    volume,
    bridge,
    createWorker: () => new Worker(new URL('../../support/test-kernel.worker.ts', import.meta.url), { type: 'module' }),
    init: { config, vfsSab: vfs?.sab, syncSab: sync?.sab },
  });
  await pool.ready;
  const pm = new ProcessManager({ builtinCommands: TEST_TARGET_NAMES, volume, pool, logger, bridge, vfsController: vfs, syncChannel: sync });
  const write = (more: Record<string, string>) => {
    for (const [path, content] of Object.entries(more)) {
      volume.apply({ op: 'mkdir', path: posix.dirname(path), recursive: true });
      volume.apply({ op: 'write', path, data: enc(content) });
    }
  };
  write(files);
  return {
    pm,
    volume,
    write,
    async run(command, args = [], opts = {}) {
      const t0 = performance.now();
      const proc = await pm.spawn(command, args, opts);
      const out = drain(proc.stdout);
      const err = drain(proc.stderr);
      const w = proc.stdin.getWriter();
      if (opts.stdin !== undefined) await w.write(enc(opts.stdin));
      if (opts.stdin !== undefined) await w.close();
      else w.releaseLock();
      const code = await proc.exit;
      return { code, stdout: await out, stderr: await err, ms: performance.now() - t0 };
    },
    dispose: () => pm.dispose(),
  };
}
