/**
 * Builtin registry for `require('node:x')` (10 §1, P6.T1.1).
 *
 * The registry itself lives in `src/engine/builtins.ts` ({@link BuiltinRegistry}) because the script
 * engine needs it during linking. This module is the **Phase 6 registration point**: it maps every
 * builtin whose polyfill has landed to a lazy factory, and it is the one place that decides what a
 * process can `require`.
 *
 * Rules (10 §1):
 * - Lazy: a factory runs on first `require` only. P0 modules are pre-warmed by
 *   {@link prewarmCorePolyfills} during pool warm-up.
 * - `node:x` and `x` resolve to the same instance — {@link BuiltinRegistry.load} strips the prefix.
 * - Anything a process asks for that is **not** registered throws `ERR_NOT_SUPPORTED` from the
 *   registry, so an unimplemented builtin is loud, never a silent `{}` (CLAUDE.md golden rule 6).
 */
import type { BuiltinRegistry } from '../engine/builtins';
import { createAssertBuiltins } from './node/assert';
import { createBufferBuiltin, type BufferCtor } from './node/buffer';
import { createChildProcessBuiltin } from './node/child_process';
import type { ChildProcessRegistry } from './node/child_process';
import { createConsoleBuiltin, type ConsoleHost } from './node/console';
import { createCryptoBuiltin } from './node/crypto';
import { createDnsBuiltin } from './node/dns';
import { createEventsBuiltin } from './node/events';
import { createAsyncHooks, createReadlineBuiltin, createReadlinePromises, createV8Builtin } from './node/extras';
import { createFsBuiltin } from './node/fs';
import { createHttpBuiltin, type HttpRegistry } from './node/http';
import { createHttpsBuiltin } from './node/https';
import { createNetBuiltin } from './node/net';
import type { WorkerWatcherRegistry } from './node/fs-watch';
import { fsConstants } from './node/fs-constants';
import { createFsPromises } from './node/fs-promises';
import { FsCore, type FsView } from './node/fs-core';
import { installNodeGlobals } from './node/globals';
import { createOsBuiltin } from './node/os';
import { createPathBuiltin } from './node/path';
import { createProcessBuiltin, type ProcessHost } from './node/process';
import {
  createConstantsBuiltin,
  createDiagnosticsChannel,
  createPerfHooks,
  createPunycodeBuiltin,
  createQuerystringBuiltin,
  StringDecoder,
} from './node/small-modules';
import { attachZlibTransforms, createStreamBuiltins } from './node/stream';
import { createTimersBuiltin, type TimersHost } from './node/timers';
import { createTtyBuiltin, decorateTtyStream } from './node/tty';
import { UNSUPPORTED_MODULES, createUnsupportedModule, moduleHintFor } from './node/unsupported';
import { createUrlModule } from './node/url';
import { createUtilBuiltin, type UtilHost } from './node/util';
import { createVmBuiltins } from './node/vm';
import { createZlibBuiltin } from './node/zlib';
import type { SyncChannelClient } from '../threading/sync-channel-client';
import type { WorkerVFS } from '../threading/worker-vfs';

/** Everything the Phase 6 polyfills need from the running process. */
export interface PolyfillHost {
  /** The worker's `process` object (already carrying pid/cwd/env/argv/stdio). */
  process: ProcessHost & Record<string, unknown>;
  /** Current working directory of the process. */
  cwd(): string;
  /** The worker global scope (`setTimeout`, `MessageChannel`, `performance`, …). */
  scope: Record<string, unknown>;
  /** `Buffer` constructor; set by {@link registerNodePolyfills} from the vendored `buffer` v6. */
  buffer?: BufferCtor;
  /** The builtin registry, for `process.getBuiltinModule`. */
  registry: BuiltinRegistry;
  /** The process's filesystem view (S6.2). */
  vfs?: WorkerVFS;
  /** Blocking kernel channel; absent in degraded mode. */
  sync?: SyncChannelClient | undefined;
  /** Configured VFS budget in MiB (`os.totalmem`). */
  memoryBudgetMb?: number;
  /** Posts a message to the kernel (watch events, child processes). */
  post?(msg: unknown, transfer?: Transferable[]): void;
  /** This process's child-process registry (the worker routes `child-*` frames to it). */
  childRegistry?: ChildProcessRegistry;
  /** This process's HTTP servers and loopback clients (S7.1). The worker routes `server-listening` here. */
  httpRegistry?: HttpRegistry;
  /**
   * This process's `fs.watch` registry. The worker owns it so the message router can deliver
   * `fs-events` frames; when absent, `fs` creates a private one (unit tests).
   */
  watcherRegistry?: WorkerWatcherRegistry;
  /** Logger for diagnostics (`logger.child('polyfill')`). */
  logger?: { debug(msg: string, meta?: Record<string, unknown>): void; warn(msg: string, meta?: Record<string, unknown>): void };
}

/** Names pre-instantiated during worker warm-up so the first `require` costs nothing (10 §1). */
export const PREWARM_NAMES = ['process', 'buffer', 'events', 'timers', 'util', 'path', 'fs'] as const;

/**
 * Registers every implemented builtin on `registry` and returns it (chainable).
 *
 * Modules that are valid in Node but have no polyfill are registered as **loud stubs** where 10 §2
 * says they are deliberately unsupported (`cluster`, `dgram`, `http2`, …), and left unregistered
 * otherwise so the registry's `ERR_NOT_SUPPORTED` is the answer.
 */
export function registerNodePolyfills(registry: BuiltinRegistry, host: PolyfillHost): BuiltinRegistry {
  const buffer = createBufferBuiltin();
  const events = createEventsBuiltin();
  const timers = createTimersBuiltin(host as TimersHost);
  const path = createPathBuiltin(() => host.cwd());

  // The real `Buffer` replaces the boot placeholder on the global scope (10 §8): guest code uses
  // the bare global far more often than `require('node:buffer')`, and both must be one class.
  host.scope.Buffer = buffer.Buffer;
  host.buffer = buffer.Buffer;
  // Node 22 globals + hide the browser-only ones (10 §8, S6.1 AC5).
  installNodeGlobals(host.scope);
  // `tty.WriteStream` colour API on the live stdio streams (10 §2, S6.3).
  const proc = host.process as unknown as { stdout?: Record<string, unknown>; stderr?: Record<string, unknown>; stdin?: Record<string, unknown> };
  if (proc.stdout) decorateTtyStream(proc.stdout, Boolean(proc.stdout.isTTY));
  if (proc.stderr) decorateTtyStream(proc.stderr, Boolean(proc.stderr.isTTY));

  const assert = createAssertBuiltins();
  const stream = createStreamBuiltins();
  const crypto = createCryptoBuiltin(host);
  const zlib = createZlibBuiltin();

  // `fs` and `fs/promises` share one core so descriptors are process-wide, as in Node.
  //
  // The view and the blocking channel are resolved **lazily** on every access: a pooled worker gets
  // its `SharedVFSReader`/`SyncChannelClient` attached per `exec`, and in degraded mode they appear
  // only once the snapshot arrives. Capturing them here would freeze the state at registration time.
  const fsView = {
    get vfs() {
      return host.vfs as FsView['vfs'];
    },
    get sync() {
      return host.sync;
    },
    cwd: () => host.cwd(),
    get process() {
      // The generated `/proc/self/*` entries read the live process (10 §4).
      return host.process as unknown as FsView['process'];
    },
  };
  let fsBuiltin: Record<string, unknown> | undefined;
  let fsPromises: Record<string, unknown> | undefined;
  let fsCore: FsCore | undefined;
  const getFsCore = (): FsCore => {
    if (!fsCore) fsCore = new FsCore(fsView as never);
    return fsCore;
  };
  const getFs = (): Record<string, unknown> => {
    if (fsBuiltin) return fsBuiltin;
    fsBuiltin = createFsBuiltin(fsView as never, host.watcherRegistry);
    const core = getFsCore();
    fsPromises = createFsPromises(core, (p, f) => core.openSync(p, f));
    fsPromises.constants = fsConstants;
    fsBuiltin.promises = fsPromises;
    return fsBuiltin;
  };

  // `readline` drives the live stdio streams, so it reads them through the process object at call
  // time (a pooled worker's streams are the same objects, but `isTTY` changes per spawn).
  const readlineHost = (): Parameters<typeof createReadlineBuiltin>[0] => ({
    ...host,
    stdin: host.process.stdin as never,
    stdout: host.process.stdout as never,
  });

  const url = createUrlModule();
  const util = createUtilBuiltin(host as UtilHost);

  // `zlib`'s stream factories need `stream`'s `Transform`, so they are attached once both exist
  // (neither module may import the other: that would be a cycle).
  attachZlibTransforms(zlib, stream);
  const vm = createVmBuiltins();

  registry
    .register('assert', () => assert.assert)
    .register('assert/strict', () => assert.strict)
    .register('buffer', () => buffer)
    .register('console', () => createConsoleBuiltin(host as ConsoleHost))
    .register('constants', () => createConstantsBuiltin(fsConstants, createOsBuiltin({ ...host, memoryBudgetMb: host.memoryBudgetMb }).constants))
    .register('child_process', () =>
      createChildProcessBuiltin({
        proc: { pid: host.process.pid, env: host.process.env, cwd: () => host.cwd() },
        post: (msg, transfer) => host.post?.(msg, transfer),
        sync: () => host.sync,
        ...(host.childRegistry ? { childRegistry: host.childRegistry } : {}),
      }),
    )
    .register('crypto', () => crypto)
    .register('diagnostics_channel', () => createDiagnosticsChannel())
    .register('dns', () => createDnsBuiltin(false))
    .register('dns/promises', () => createDnsBuiltin(true))
    .register('events', () => events)
    .register('http', () => createHttpBuiltin(host))
    .register('https', () => createHttpsBuiltin(host))
    .register('net', () => createNetBuiltin(host))
    .register('fs', getFs)
    .register('fs/promises', () => {
      getFs();
      return fsPromises;
    })
    .register('async_hooks', () => createAsyncHooks())
    .register('readline', () => createReadlineBuiltin(readlineHost()))
    .register('readline/promises', () => createReadlinePromises(readlineHost()))
    .register('v8', () => createV8Builtin())
    .register('os', () => createOsBuiltin({ ...host, memoryBudgetMb: host.memoryBudgetMb }))
    .register('path', () => path)
    .register('path/posix', () => path.posix)
    .register('path/win32', () => path.win32)
    .register('perf_hooks', () => createPerfHooks())
    .register('process', () => createProcessBuiltin(host))
    .register('punycode', () => createPunycodeBuiltin())
    .register('querystring', () => createQuerystringBuiltin())
    .register('stream', () => stream.stream)
    .register('stream/promises', () => stream.promises)
    .register('stream/web', () => stream.web)
    .register('stream/consumers', () => stream.consumers)
    .register('string_decoder', () => ({ StringDecoder }))
    .register('timers', () => timers)
    .register('timers/promises', () => createTimersPromises(timers))
    .register('tty', () => createTtyBuiltin(host))
    .register('url', () => url)
    .register('util', () => util)
    .register('util/types', () => util.types)
    .register('vm', () => vm.vm)
    .register('zlib', () => zlib);

  // Deliberately unsupported modules (10 §2): loud on call, present on `typeof` (S6.6).
  for (const [name, members] of Object.entries(UNSUPPORTED_MODULES)) {
    registry.register(name, () => createUnsupportedModule(name, members, moduleHintFor(name)));
  }

  // P0 modules are global state, not just modules: `process`, `console` and `Buffer` must be the
  // real implementations *before* any guest code runs, whether or not it requires them (10 §1
  // rule 1). Instantiating them here upgrades the boot placeholders installed by
  // `setupWorkerGlobals`. `console` is loaded explicitly because it is a global but not in the P0
  // module list of 10 §1.
  for (const name of [...PREWARM_NAMES, 'console']) {
    try {
      registry.load(name);
    } catch (err) {
      host.logger?.warn(`polyfill warm-up failed for ${name}`, { module: name, error: String(err) });
    }
  }

  return registry;
}

/** `timers/promises`: the promise wrappers over the same `Timeout` objects (10 §2). */
function createTimersPromises(timers: ReturnType<typeof createTimersBuiltin>): Record<string, unknown> {
  return {
    setTimeout: (ms?: number, value?: unknown, opts?: { signal?: AbortSignal }) =>
      new Promise((resolve, reject) => {
        if (opts?.signal?.aborted) {
          reject(abortError());
          return;
        }
        const t = timers.setTimeout(() => resolve(value), ms);
        opts?.signal?.addEventListener('abort', () => {
          timers.clearTimeout(t);
          reject(abortError());
        });
      }),
    setImmediate: (value?: unknown) => new Promise((resolve) => timers.setImmediate(() => resolve(value))),
    setInterval: async function* (ms?: number, value?: unknown) {
      for (;;) {
        await new Promise((resolve) => timers.setTimeout(resolve, ms));
        yield value;
      }
    },
    scheduler: {
      wait: (ms: number) => new Promise((resolve) => timers.setTimeout(resolve, ms)),
      yield: () => new Promise((resolve) => timers.setImmediate(resolve)),
    },
  };
}

function abortError(): Error {
  const err = new Error('The operation was aborted');
  (err as Error & { name: string; code: string }).name = 'AbortError';
  (err as Error & { name: string; code: string }).code = 'ABORT_ERR';
  return err;
}

/**
 * Instantiates the P0 modules during warm-up so the first guest `require` does not pay for module
 * setup (10 §1 rule 1, 08 §2). Failure of any single module must not break boot: a broken polyfill
 * is a loud error at `require` time, not a dead worker.
 */
export function prewarmCorePolyfills(registry: BuiltinRegistry, host: PolyfillHost, log?: PolyfillHost['logger']): void {
  for (const name of PREWARM_NAMES) {
    try {
      registry.load(name);
    } catch {
      log?.warn(`polyfill warm-up failed for ${name}`, { module: name });
    }
    void host;
  }
}
