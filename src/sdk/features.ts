/**
 * Feature detection and runtime mode (FR-1.3, FR-1.4, 05 §11, S1.5).
 *
 * `detectFeatures()` is synchronous and safe to call anywhere: every probe runs in try/catch and
 * never throws. Two probes are inferred on the main thread because browsers expose the real API
 * only inside dedicated workers:
 *  - `atomicsWait`: `Atomics.wait` throws on the main thread by design; workers may block whenever
 *    shared memory exists, so it is `sharedMemory && typeof Atomics.wait === 'function'`.
 *  - `opfsSyncHandle`: `createSyncAccessHandle` is worker-only. Inside a worker it is probed directly;
 *    on the main thread it is inferred from OPFS support (all NFR-7 browsers ship both together).
 * The browser test checks both inferences against a real worker.
 */

/** Raw capability probes (04 S1.5 AC1). */
export interface FeatureProbes {
  /** `SharedArrayBuffer` usable: the page is cross-origin isolated. */
  sharedMemory: boolean;
  /** Workers can block with `Atomics.wait` (SyncChannel, SharedVFS seqlock). */
  atomicsWait: boolean;
  /** A shared `WebAssembly.Memory` can be created (WASI threads: Tailwind Oxide, Rolldown). */
  wasmThreads: boolean;
  /** Origin Private File System (`navigator.storage.getDirectory`). */
  opfs: boolean;
  /** OPFS `createSyncAccessHandle` (in workers), used by the persistence worker (07 §7). */
  opfsSyncHandle: boolean;
  serviceWorker: boolean;
  /** `CompressionStream` / `DecompressionStream` with gzip. */
  compressionStreams: boolean;
  /** `new Worker(url, { type: 'module' })`. */
  moduleWorkers: boolean;
}

/** Runtime mode (05 §6.1): `full` needs shared memory + blocking workers, else `degraded`. */
export type FeatureMode = 'full' | 'degraded';

/** Probes plus derived flags, as exposed on `runtime.features` (03 §1.1). */
export interface RuntimeFeatures extends FeatureProbes {
  mode: FeatureMode;
  /** `execSync` / `spawnSync` / sync writes (FR-3.4, FR-3.6). */
  syncSpawn: boolean;
  /** Tailwind CSS v4 Oxide (`wasm32-wasip1-threads`, 13 §3.6). */
  tailwindOxide: boolean;
  /** Vite 8 / Rolldown WASI threads (13 §3.4). */
  vite8: boolean;
}

/** The globals the probes read. Defaults to `globalThis`; tests pass fakes. */
export type FeatureScope = Partial<{
  crossOriginIsolated: boolean;
  SharedArrayBuffer: unknown;
  Atomics: { wait?: unknown };
  WebAssembly: { Memory: new (d: { initial: number; maximum: number; shared: boolean }) => { buffer: unknown } };
  navigator: { storage?: { getDirectory?: unknown }; serviceWorker?: unknown };
  FileSystemSyncAccessHandle: unknown;
  FileSystemFileHandle: { prototype: object };
  CompressionStream: unknown;
  DecompressionStream: new (format: string) => unknown;
  Worker: new (url: string, opts: object) => { terminate(): void };
  WorkerGlobalScope: unknown;
}>;

function probe(fn: () => boolean): boolean {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

/** Probes this browser's capabilities (never throws, no side effects that outlive the call). */
export function detectFeatures(scope: FeatureScope = globalThis as unknown as FeatureScope): FeatureProbes {
  const sharedMemory = probe(() => {
    if (scope.crossOriginIsolated !== true || typeof scope.SharedArrayBuffer !== 'function') return false;
    const Sab = scope.SharedArrayBuffer as new (n: number) => unknown;
    return new Sab(8) instanceof Sab;
  });

  const atomicsWait = sharedMemory && probe(() => typeof scope.Atomics?.wait === 'function');

  const wasmThreads =
    sharedMemory &&
    probe(() => {
      const Memory = scope.WebAssembly?.Memory;
      if (!Memory) return false;
      const memory = new Memory({ initial: 1, maximum: 1, shared: true });
      return memory.buffer instanceof (scope.SharedArrayBuffer as new (n: number) => unknown);
    });

  const opfs = probe(() => typeof scope.navigator?.storage?.getDirectory === 'function');

  const opfsSyncHandle =
    opfs &&
    probe(() => {
      const inWorker = typeof scope.WorkerGlobalScope === 'function';
      if (typeof scope.FileSystemSyncAccessHandle === 'function') return true;
      const proto = scope.FileSystemFileHandle?.prototype;
      if (proto && 'createSyncAccessHandle' in proto) return true;
      // Main thread: the API is worker-only, so infer it from OPFS (NFR-7 browsers ship both).
      return !inWorker && typeof scope.FileSystemFileHandle === 'function';
    });

  const serviceWorker = probe(() => !!scope.navigator && 'serviceWorker' in scope.navigator && scope.navigator.serviceWorker != null);

  const compressionStreams = probe(() => {
    if (typeof scope.CompressionStream !== 'function' || typeof scope.DecompressionStream !== 'function') return false;
    new scope.DecompressionStream('gzip');
    return true;
  });

  const moduleWorkers = probe(() => {
    if (typeof scope.Worker !== 'function') return false;
    let supported = false;
    const options = {
      get type() {
        supported = true;
        return 'module';
      },
    };
    try {
      // An invalid URL throws synchronously *after* the options dictionary (and `type`) is read,
      // so no worker is ever created.
      new scope.Worker('http://[', options).terminate();
    } catch {
      // expected
    }
    return supported;
  });

  return { sharedMemory, atomicsWait, wasmThreads, opfs, opfsSyncHandle, serviceWorker, compressionStreams, moduleWorkers };
}

/** Full mode needs shared memory and blocking workers (FR-1.3/FR-1.4, 05 §6.1). */
export function deriveMode(p: FeatureProbes): FeatureMode {
  return p.sharedMemory && p.atomicsWait ? 'full' : 'degraded';
}

/** Adds the mode and derived feature flags used by later stories (P1.T5.3). */
export function deriveRuntimeFeatures(p: FeatureProbes): RuntimeFeatures {
  const mode = deriveMode(p);
  const threads = mode === 'full' && p.wasmThreads;
  return { ...p, mode, syncSpawn: mode === 'full', tailwindOxide: threads, vite8: threads };
}
