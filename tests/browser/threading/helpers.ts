import { Logger } from '../../../src/shared/logger';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { SharedVFSController, type SharedVFSControllerOptions } from '../../../src/threading/shared-vfs';
import { VfsBridge } from '../../../src/threading/vfs-bridge';

export const enc = (s: string) => new TextEncoder().encode(s);
export const dec = (b: Uint8Array) => new TextDecoder().decode(b);

export function quietLogger() {
  return Logger.create({ level: 'error' });
}

/** Volume + controller + bridge wired like the kernel does it. */
export function kernel(opts: Partial<SharedVFSControllerOptions> = {}) {
  const logger = quietLogger();
  const volume = new MemoryVolume({ budgetBytes: 1024 * 1024 * 1024, logger });
  const controller = new SharedVFSController({ volume, logger, sizeMb: 64, ...opts });
  const bridge = new VfsBridge({ volume, logger, controller });
  return { logger, volume, controller, bridge };
}

/**
 * Wraps a module worker with a message queue. Callers create the worker with a literal
 * `new Worker(new URL('./workers/x.worker.ts', import.meta.url), { type: 'module' })` (Vite needs it static).
 */
export function wrapWorker(worker: Worker): { worker: Worker; next: <T>() => Promise<T> } {
  const queue: unknown[] = [];
  const waiters: Array<(v: unknown) => void> = [];
  worker.addEventListener('message', (e) => {
    const w = waiters.shift();
    if (w) w(e.data);
    else queue.push(e.data);
  });
  worker.addEventListener('error', (e) => {
    const w = waiters.shift();
    w?.({ error: e.message });
  });
  const next = <T>() =>
    new Promise<T>((resolve) => {
      if (queue.length > 0) resolve(queue.shift() as T);
      else waiters.push(resolve as (v: unknown) => void);
    });
  return { worker, next };
}
