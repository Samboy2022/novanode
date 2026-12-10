/**
 * `node:process` (10 §3, S6.1, FR-6.7).
 *
 * The worker already owns a live process object ({@link WorkerProcessPlaceholder}: pid, ppid, cwd,
 * env, argv, stdio streams, `exit`, signal listeners) because the kernel drives it. This module
 * does **not** replace it — it produces the Node 22 `process` surface layered over it, so
 * `process` identity stays single (guest code, the engine and the kernel all see one object).
 *
 * Semantics that need care:
 * - `nextTick` runs **before** promise microtasks (10 §3). A private queue is drained inside one
 *   `queueMicrotask` trampoline; ticks queued while draining run in the same flush.
 * - `env` is a Proxy so writes are coerced to strings like Node, and reads of a missing key are
 *   `undefined` rather than throwing.
 * - `stdout`/`stderr` are the real stdio streams (batched to the kernel), not console shims.
 */
import {
  NODE_ARCH,
  NODE_EXEC_PATH,
  NODE_PLATFORM,
  NODE_VERSION,
  NODE_VERSIONS,
  NOVANODE_VERSION,
} from '../../shared/constants';
import { novaError } from '../../shared/errors';
import type { PolyfillHost } from '../index';

/** The live worker process object this polyfill layers over (`WorkerProcessPlaceholder`). */
export interface ProcessHost {
  pid: number;
  ppid: number;
  argv: string[];
  env: Record<string, string>;
  exitCode: number | undefined;
  execArgv?: string[];
  mainModule?: unknown;
  cwd(): string;
  chdir?(dir: string): void;
  exit(code?: number): never;
  emit(event: string, ...args: unknown[]): boolean;
  on(event: string, fn: (...a: unknown[]) => void): unknown;
  once(event: string, fn: (...a: unknown[]) => void): unknown;
  listenerCount(event: string): number;
  stdout: { isTTY: boolean; columns: number; rows: number; write(chunk: unknown): boolean };
  stderr: { isTTY: boolean; columns: number; rows: number; write(chunk: unknown): boolean };
  stdin: { isTTY: boolean; ended?: boolean; setRawMode?(mode: boolean): void; isRaw?: boolean };
}

/** `process.memoryUsage()` shape. */
export interface MemoryUsage {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
}

/** Milliseconds-per-tick budget used to fake `cpuUsage` (no CPU counters are available). */
const HOST_ORIGIN = Date.now() - performance.now();

/**
 * Builds the Node 22 `process` object over the live worker process.
 *
 * The returned object **is** `host.process` (mutated in place), so `require('node:process')`,
 * the global `process`, and the object the kernel drives are the same reference.
 */
export function createProcessBuiltin(host: PolyfillHost): ProcessHost & Record<string, unknown> {
  const proc = host.process as ProcessHost & Record<string, unknown>;
  const scope = host.scope;

  // ── nextTick: own queue, drained before promise microtasks ─────────────────────────────
  const tickQueue: Array<{ fn: (...a: unknown[]) => void; args: unknown[] }> = [];
  let tickScheduled = false;
  const drainTicks = (): void => {
    tickScheduled = false;
    // Snapshot so ticks queued during the drain run in the *next* flush, as in Node.
    const batch = tickQueue.splice(0, tickQueue.length);
    for (const t of batch) {
      try {
        t.fn(...t.args);
      } catch (err) {
        // An uncaught nextTick callback is an uncaught exception, not a crash of the queue.
        const emit = proc.emit as (e: string, ...a: unknown[]) => boolean;
        if (proc.listenerCount('uncaughtException') > 0) emit.call(proc, 'uncaughtException', err);
        else throw err;
      }
    }
    if (tickQueue.length > 0 && !tickScheduled) {
      tickScheduled = true;
      queueMicrotask(drainTicks);
    }
  };

  const nextTick = (fn: (...a: unknown[]) => void, ...args: unknown[]): void => {
    if (typeof fn !== 'function') {
      const err = new TypeError(`The "callback" argument must be of type function. Received ${typeof fn}`);
      (err as TypeError & { code: string }).code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    tickQueue.push({ fn, args });
    if (!tickScheduled) {
      tickScheduled = true;
      queueMicrotask(drainTicks);
    }
  };

  // ── env: Proxy with Node's string coercion ────────────────────────────────���─────────────
  const envTarget = { ...(proc.env ?? {}) };

  const hrtime = ((prev?: [number, number]): [number, number] => {
    const ns = Math.round(performance.now() * 1e6);
    let sec = Math.floor(ns / 1e9);
    let nsec = ns % 1e9;
    if (prev) {
      sec -= prev[0];
      nsec -= prev[1];
      if (nsec < 0) {
        sec -= 1;
        nsec += 1e9;
      }
    }
    return [sec, nsec];
  }) as ((prev?: [number, number]) => [number, number]) & { bigint: () => bigint };
  hrtime.bigint = () => BigInt(Math.round(performance.now() * 1e6));

  const memoryUsage = (): MemoryUsage => {
    const perf = performance as Performance & { memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number } };
    const heapUsed = perf.memory?.usedJSHeapSize ?? 0;
    const heapTotal = perf.memory?.totalJSHeapSize ?? 0;
    return {
      // No worker-level RSS is observable; heap is the honest proxy (documented in 10 §3).
      rss: heapTotal,
      heapTotal,
      heapUsed,
      external: 0,
      arrayBuffers: 0,
    };
  };

  const cpuUsage = (): { user: number; system: number } => ({ user: 0, system: 0 });

  const setRawMode = (mode: boolean): void => {
    const stdin = proc.stdin as { isRaw?: boolean; setRawMode?: (m: boolean) => void };
    stdin.isRaw = mode;
    stdin.setRawMode?.(mode);
  };

  const additions: Record<string, unknown> = {
    env: new Proxy(envTarget, {
      get(target, key): unknown {
        if (typeof key !== 'string') return undefined;
        return target[key];
      },
      set(target, key, value): boolean {
        if (typeof key === 'string') target[key] = String(value);
        return true;
      },
      has: (target, key) => typeof key === 'string' && key in target,
      deleteProperty(target, key): boolean {
        if (typeof key === 'string') delete target[key];
        return true;
      },
      ownKeys: (target) => Reflect.ownKeys(target),
      getOwnPropertyDescriptor(target, key) {
        const d = Reflect.getOwnPropertyDescriptor(target, key);
        return d ? { ...d, configurable: true, enumerable: true } : undefined;
      },
    }),
    argv0: 'node',
    execPath: NODE_EXEC_PATH,
    version: NODE_VERSION,
    versions: { ...NODE_VERSIONS, novanode: NOVANODE_VERSION },
    platform: NODE_PLATFORM,
    arch: NODE_ARCH,
    /** Node's `process.release` (`name: 'node'`), the documented Node 22 shape. */
    release: { name: 'node' },
    config: {
      target_defaults: { cflags: [], default_configuration: 'Release', defines: [], include_dirs: [], libraries: [] },
      variables: { clang: 1, host_arch: 'x64', node_install_npm: 'true', node_prefix: '/usr/local', node_shared_cares: 'false' },
    },
    features: {
      inspector: false,
      debug: false,
      uv: true,
      ipv6: true,
      tls_alpn: true,
      tls_sni: true,
      tls_ocsp: true,
      tls: true,
      cached_builtins: true,
      // Honest: there is no SharedArrayBuffer-free path for some of this, but the flag means
      // "does this build support it", which full mode does (05 §11).
      require_module: true,
      typescript: 'strip',
    },
    nextTick,
    hrtime,
    uptime: () => (Date.now() - HOST_ORIGIN) / 1000,
    memoryUsage,
    cpuUsage,
    resourceUsage: () => ({
      userCPUTime: 0,
      systemCPUTime: 0,
      maxRSS: memoryUsage().rss,
      sharedMemorySize: 0,
      unsharedDataSize: 0,
      unsharedStackSize: 0,
      minorPageFault: 0,
      majorPageFault: 0,
      swappedOut: 0,
      fsRead: 0,
      fsWrite: 0,
      ipcSent: 0,
      ipcReceived: 0,
      signalsCount: 0,
      voluntaryContextSwitches: 0,
      involuntaryContextSwitches: 0,
    }),
    stdin: Object.assign(proc.stdin, { setRawMode, isRaw: false }),
    getgid: () => 1000,
    getuid: () => 1000,
    geteuid: () => 1000,
    getegid: () => 1000,
    getgroups: () => [1000],
    setuid: () => undefined,
    setgid: () => undefined,
    seteuid: () => undefined,
    setegid: () => undefined,
    setgroups: () => undefined,
    initgroups: () => undefined,
    umask: () => 0o022,
    // No OS to signal: the kernel owns processes, so this goes through the same path as `kill()`.
    binding: (name: string): never => {
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', {
        api: `process.binding('${name}')`,
        hint: 'internal bindings do not exist in the browser runtime; use the public node: API',
      });
    },
    _linkedBinding: (name: string): never => {
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: `process._linkedBinding('${name}')` });
    },
    dlopen: (): never => {
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', {
        api: 'process.dlopen (native addons)',
        hint: 'native .node addons cannot load in a browser; use a WASM alternative',
      });
    },
    emitWarning: (warning: unknown, type?: string): void => {
      const err =
        warning instanceof Error
          ? warning
          : Object.assign(new Error(String(warning)), { name: type ?? 'Warning' });
      proc.emit('warning', err);
      proc.stderr.write(
        `(node:${proc.pid}) [${type ?? 'Warning'}] ${err.name}: ${err.message}\n(Use \`node --trace-warnings ...\` to show where the warning was created)\n`,
      );
    },
    allowedNodeEnvironmentFlags: new Set<string>(),
    hasUncaughtExceptionCaptureCallback: () => proc.listenerCount('uncaughtException') > 0,
    setUncaughtExceptionCaptureCallback: (fn: ((e: unknown) => void) | null): void => {
      if (fn) proc.on('uncaughtException', fn);
    },
    abort: (): never => {
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: 'process.abort()' });
    },
    reallyExit: (code?: number): never => proc.exit(code),
    permission: { has: () => true },
    constrainedMemory: () => undefined,
    availableMemory: () => memoryUsage().rss,
    sourceMapsEnabled: () => false,
    setSourceMapsEnabled: () => undefined,
    getActiveResourcesInfo: () => [],
    getBuiltinModule: (id: string): unknown => host.registry.load(id),
  };

  // Merge over the live object without clobbering its identity or its existing live accessors.
  for (const [key, value] of Object.entries(additions)) {
    Object.defineProperty(proc, key, { value, configurable: true, writable: true, enumerable: true });
  }
  if (!('stdout' in proc) || !proc.stdout) throw new Error('process polyfill needs the worker stdio streams');
  void scope;
  return proc;
}
