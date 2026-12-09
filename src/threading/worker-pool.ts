/**
 * `WorkerPool` (kernel): maintains warm, single-use Process Workers (08 §2, FR-4.6, S4.1).
 *
 * - Default pool size = 2 (configurable 0–4, 06 §8 `poolSize`).
 * - Warm-up sends `init` (config + SAB handles + per-worker `ProcessControl`) and awaits `ready`,
 *   verifying the worker's `__NN_BUILD__` matches the SDK (`ERR_ARTIFACT_MISMATCH`, 06 §10).
 * - Workers are **single-use**: `discard()` always calls `worker.terminate()` and refills in the
 *   background so process state never leaks across runs.
 * - On `memory-pressure` (80 % volume budget), the pool shrinks to 0 warm workers until usage
 *   drops below the 70 % re-arm ratio (S4.1 AC4).
 */
import { DEFAULT_POOL_SIZE, MAX_POOL_SIZE, PROCESS_CONTROL_BYTES } from '../shared/constants';
import { novaError } from '../shared/errors';
import type { Logger } from '../shared/logger';
import { isWorkerToKernel } from '../shared/protocol.guards';
import type { KernelToWorker, WorkerConfig } from '../shared/protocol';
import { PRESSURE_REARM_RATIO, type MemoryVolume, type Unsubscribe } from '../vfs/memory-volume';
import { ProcessControl } from './process-control';
import type { VfsBridge } from './vfs-bridge';

/** Minimal `Worker` interface used by the kernel (real `Worker` or unit-test double). */
export interface WorkerLike {
  onmessage: ((e: MessageEvent) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
  postMessage(message: KernelToWorker, transfer?: Transferable[]): void;
  terminate(): void;
}

/** Payload sent in `init` to every worker during warm-up (08 §2, §8.1). */
export interface WorkerInitPayload {
  config: WorkerConfig;
  /**
   * SharedVFS buffer, or a getter for it. Pass the getter (`() => controller.sab`) in full mode:
   * compaction replaces the buffer, and every new worker must start on the current one.
   */
  vfsSab?: SharedArrayBuffer | (() => SharedArrayBuffer);
  syncSab?: SharedArrayBuffer;
}

/** One ready-to-exec worker handed out by {@link WorkerPool.acquire}. */
export interface PooledWorker {
  readonly worker: WorkerLike;
  readonly workerId: string;
  /** Shared `ProcessControl` in full mode; local fallback view in degraded mode. */
  readonly control: ProcessControl | null;
  readonly controlView: Int32Array;
}

/** Options for {@link WorkerPool}. */
export interface WorkerPoolOptions {
  /** URL of `__worker__.js` (default `'/__worker__.js'`). */
  url?: string | URL;
  /** Target warm worker count (default 2, range 0–4). */
  size?: number;
  /** `init` payload sent to every worker. */
  init: WorkerInitPayload;
  logger: Logger;
  /** Worker script type (default `'classic'` for the IIFE build, 08 §1; `'module'` for Vite dev). */
  workerType?: 'classic' | 'module';
  /** Custom worker constructor (Vite static `new Worker(new URL(...))` or unit test double). */
  createWorker?: () => WorkerLike;
  /** Optional `MemoryVolume` to auto-shrink to 0 on `memory-pressure` and refill when cleared. */
  volume?: MemoryVolume;
  /** Optional `VfsBridge` so idle warm workers receive `vfs-remap` and forward `vfs-remap-ack`. */
  bridge?: VfsBridge;
  /** Max ms to wait for a worker to post `ready` (default 15 s). */
  readyTimeoutMs?: number;
}

interface IdleEntry {
  pooled: PooledWorker;
  /** Negative id under which the worker is registered with the bridge while not running a process. */
  poolBridgeId: number;
}

interface Initialised {
  pooled: PooledWorker;
  poolBridgeId: number;
}

/**
 * Pool of pre-initialised Process Workers (08 §2).
 */
export class WorkerPool {
  readonly size: number;
  /** Resolves once the initial warm-up batch reaches `size` (or rejects if boot warm-up fails). */
  readonly ready: Promise<void>;

  private readonly url: string | URL;
  private readonly workerType: 'classic' | 'module';
  private readonly createWorkerFn: () => WorkerLike;
  private readonly init: WorkerInitPayload;
  private readonly log: Logger;
  private readonly bridge: VfsBridge | undefined;
  private readonly readyTimeoutMs: number;
  private readonly unsubscribes: Unsubscribe[] = [];

  private readonly warm: IdleEntry[] = [];
  private readonly warming = new Set<Promise<void>>();
  private nextPoolBridgeId = -1;
  private underPressure = false;
  private disposed = false;

  constructor(opts: WorkerPoolOptions) {
    const size = opts.size ?? DEFAULT_POOL_SIZE;
    if (!Number.isInteger(size) || size < 0 || size > MAX_POOL_SIZE) {
      throw new RangeError(`poolSize must be an integer between 0 and ${MAX_POOL_SIZE} (got ${String(size)})`);
    }
    this.size = size;
    this.url = opts.url ?? '/__worker__.js';
    this.workerType = opts.workerType ?? 'classic';
    this.createWorkerFn = opts.createWorker ?? (() => new Worker(this.url, { type: this.workerType }));
    this.init = opts.init;
    this.log = opts.logger.child('worker-pool');
    this.bridge = opts.bridge;
    this.readyTimeoutMs = opts.readyTimeoutMs ?? 15_000;

    if (opts.volume) {
      const vol = opts.volume;
      this.unsubscribes.push(
        vol.on('memory-pressure', () => this.setMemoryPressure(true)),
        vol.on('op', () => {
          if (this.underPressure && vol.usage().bytes / vol.budgetBytes < PRESSURE_REARM_RATIO) {
            this.setMemoryPressure(false);
          }
        }),
      );
    }

    this.ready = this.initialFill();
  }

  /** Number of warm workers currently sitting idle in the pool. */
  get warmCount(): number {
    return this.warm.length;
  }

  /** True while the pool is shrunk to 0 due to `memory-pressure`. */
  get underMemoryPressure(): boolean {
    return this.underPressure;
  }

  private async initialFill(): Promise<void> {
    if (this.size === 0) return;
    const tasks: Array<Promise<void>> = [];
    for (let i = 0; i < this.size; i++) tasks.push(this.spawnToPool());
    await Promise.all(tasks);
  }

  /**
   * Acquires a warm worker in O(1) and schedules a background refill. If no warm worker is ready,
   * logs `pool-miss` and cold-starts one immediately (08 §2).
   */
  async acquire(): Promise<PooledWorker> {
    if (this.disposed) throw novaError('ERR_INTERNAL', { detail: 'WorkerPool is disposed' });
    const entry = this.warm.shift();
    if (entry) {
      this.detachIdleWorker(entry);
      this.refill();
      return entry.pooled;
    }
    this.log.info('pool-miss', { warming: this.warming.size, underPressure: this.underPressure });
    const cold = await this.createAndInitWorker();
    this.bridge?.removeWorker(cold.poolBridgeId);
    this.refill();
    return cold.pooled;
  }

  /**
   * Terminates a used worker and schedules a background refill. A used worker is **never**
   * returned to the pool (08 §2).
   */
  discard(pooled: PooledWorker): void {
    try {
      pooled.worker.onmessage = null;
      pooled.worker.onerror = null;
      pooled.worker.terminate();
    } catch {
      // Ignore terminate errors on an already-dead worker.
    }
    this.refill();
  }

  /**
   * Toggles memory-pressure mode (S4.1 AC4). When `active` is true, all warm idle workers are
   * terminated immediately and background refills stop until `setMemoryPressure(false)`.
   */
  setMemoryPressure(active: boolean): void {
    if (this.underPressure === active) return;
    this.underPressure = active;
    if (active) {
      const count = this.warm.length;
      while (this.warm.length > 0) {
        const entry = this.warm.pop()!;
        this.detachIdleWorker(entry);
        try {
          entry.pooled.worker.terminate();
        } catch {
          // Ignore.
        }
      }
      this.log.info('shrunk pool on memory-pressure', { terminated: count });
    } else {
      this.log.info('memory-pressure cleared; refilling pool', { target: this.size });
      this.refill();
    }
  }

  /** Waits for any in-flight background refill tasks to settle (useful in tests). */
  async waitForRefill(): Promise<void> {
    while (this.warming.size > 0) {
      await Promise.allSettled([...this.warming]);
    }
  }

  private refill(): void {
    if (this.disposed || this.underPressure) return;
    const needed = this.size - (this.warm.length + this.warming.size);
    for (let i = 0; i < needed; i++) {
      void this.spawnToPool().catch((e) => {
        this.log.warn('background worker warm-up failed', { error: String(e) });
      });
    }
  }

  private spawnToPool(): Promise<void> {
    const task = this.createAndInitWorker().then(({ pooled, poolBridgeId }) => {
      if (this.disposed || this.underPressure || this.warm.length >= this.size) {
        this.bridge?.removeWorker(poolBridgeId);
        pooled.worker.terminate();
        return;
      }
      const entry: IdleEntry = { pooled, poolBridgeId };
      this.attachIdleWorker(entry);
      this.warm.push(entry);
    });
    this.warming.add(task);
    const cleanup = () => this.warming.delete(task);
    task.then(cleanup, cleanup);
    return task;
  }

  private attachIdleWorker(entry: IdleEntry): void {
    entry.pooled.worker.onmessage = (e: MessageEvent) => {
      if (isWorkerToKernel(e.data) && e.data.type === 'vfs-remap-ack') {
        this.bridge?.ackRemap(e.data.generation);
      }
    };
    // A warm worker that dies while idle must never be handed out (review fix #7).
    entry.pooled.worker.onerror = (e: ErrorEvent) => {
      e.preventDefault?.();
      const at = this.warm.indexOf(entry);
      if (at >= 0) this.warm.splice(at, 1);
      this.detachIdleWorker(entry);
      try {
        entry.pooled.worker.terminate();
      } catch {
        // Ignore.
      }
      this.log.warn('idle worker crashed; replacing it', { workerId: entry.pooled.workerId, error: e.message });
      this.refill();
    };
  }

  private detachIdleWorker(entry: IdleEntry): void {
    this.bridge?.removeWorker(entry.poolBridgeId);
    entry.pooled.worker.onmessage = null;
    entry.pooled.worker.onerror = null;
  }

  private createAndInitWorker(): Promise<Initialised> {
    const worker = this.createWorkerFn();
    // Registered for vfs-sync / vfs-remap from the start, so a compaction during warm-up is not missed.
    const poolBridgeId = this.nextPoolBridgeId--;
    this.bridge?.addWorker(poolBridgeId, worker);
    const canShare = this.init.config.mode === 'full' && typeof SharedArrayBuffer !== 'undefined';
    const control = canShare ? new ProcessControl() : null;
    const controlView = control ? control.view : new Int32Array(PROCESS_CONTROL_BYTES / 4);

    return new Promise<Initialised>((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        this.bridge?.removeWorker(poolBridgeId);
        worker.terminate();
        reject(err);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        worker.terminate();
        this.bridge?.removeWorker(poolBridgeId);
        reject(novaError('ERR_INTERNAL', { detail: `Worker failed to post ready within ${this.readyTimeoutMs} ms` }));
      }, this.readyTimeoutMs);

      worker.onerror = (e: ErrorEvent) => {
        e.preventDefault?.();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fail(novaError('ERR_WORKER_CRASHED', { pid: 0, reason: e.message || 'worker error during init' }));
      };

      worker.onmessage = (e: MessageEvent) => {
        if (settled) return;
        if (isWorkerToKernel(e.data) && e.data.type === 'vfs-remap-ack') {
          this.bridge?.ackRemap(e.data.generation);
          return;
        }
        if (!isWorkerToKernel(e.data) || e.data.type !== 'ready') {
          this.log.warn('protocol-violation: unexpected message during worker init');
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (e.data.build !== this.init.config.build) {
          fail(
            novaError('ERR_ARTIFACT_MISMATCH', {
              sdk: this.init.config.build,
              artifact: '__worker__.js',
              found: e.data.build,
            }),
          );
          return;
        }
        worker.onmessage = null;
        worker.onerror = null;
        resolve({ pooled: { worker, workerId: e.data.workerId, control, controlView }, poolBridgeId });
      };

      const initMsg: Extract<KernelToWorker, { type: 'init' }> = {
        type: 'init',
        config: this.init.config,
      };
      const vfsSab = typeof this.init.vfsSab === 'function' ? this.init.vfsSab() : this.init.vfsSab;
      if (vfsSab) initMsg.vfsSab = vfsSab;
      if (this.init.syncSab) initMsg.syncSab = this.init.syncSab;
      if (control) initMsg.controlSab = control.sab;
      worker.postMessage(initMsg);
    });
  }

  /** Terminates all warm workers and detaches volume listeners. */
  dispose(): void {
    this.disposed = true;
    while (this.unsubscribes.length > 0) this.unsubscribes.pop()?.();
    while (this.warm.length > 0) {
      const entry = this.warm.pop()!;
      this.detachIdleWorker(entry);
      try {
        entry.pooled.worker.terminate();
      } catch {
        // Ignore.
      }
    }
  }
}
