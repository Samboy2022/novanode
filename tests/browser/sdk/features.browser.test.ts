import { describe, expect, inject, it } from 'vitest';
import { deriveRuntimeFeatures, detectFeatures } from '../../../src/sdk/features';

/** Probes the worker-only APIs for real, inside a dedicated worker. */
function probeInWorker(): Promise<{ atomicsWait: boolean; opfsSyncHandle: boolean; detected: Record<string, boolean> }> {
  const source = `
    self.onmessage = () => {
      let atomicsWait = false;
      try {
        if (typeof SharedArrayBuffer === 'function') {
          atomicsWait = Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 1, 0) === 'not-equal';
        }
      } catch {}
      const opfsSyncHandle = typeof FileSystemSyncAccessHandle === 'function'
        || (typeof FileSystemFileHandle === 'function' && 'createSyncAccessHandle' in FileSystemFileHandle.prototype);
      self.postMessage({ atomicsWait, opfsSyncHandle });
    };`;
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  return new Promise((resolve, reject) => {
    worker.onmessage = (e) => {
      worker.terminate();
      resolve({ ...e.data, detected: {} });
    };
    worker.onerror = (e) => reject(new Error(e.message));
    worker.postMessage(null);
  });
}

describe('S1.5 feature detection in real browsers', () => {
  const isolated = inject('isolated');
  const features = detectFeatures();
  const runtime = deriveRuntimeFeatures(features);

  it('AC1: all eight probes are booleans', () => {
    expect(Object.keys(features)).toHaveLength(8);
    for (const [k, v] of Object.entries(features)) expect(typeof v, k).toBe('boolean');
  });

  it.runIf(isolated)('AC2 (isolated page): sharedMemory true, mode full', () => {
    expect(features.sharedMemory).toBe(true);
    expect(features.atomicsWait).toBe(true);
    expect(runtime.mode).toBe('full');
    expect(runtime.syncSpawn).toBe(true);
  });

  it.runIf(!isolated)('AC2 (no COOP/COEP): sharedMemory false, mode degraded', () => {
    expect(features.sharedMemory).toBe(false);
    expect(runtime.mode).toBe('degraded');
    expect(runtime.syncSpawn).toBe(false);
    expect(runtime.tailwindOxide).toBe(false);
  });

  it('AC3: wasmThreads matches whether a shared WebAssembly.Memory can be created and shared', () => {
    let canCreate = false;
    try {
      canCreate = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer instanceof SharedArrayBuffer;
    } catch {
      canCreate = false;
    }
    expect(features.wasmThreads).toBe(canCreate && features.sharedMemory);
    if (isolated) expect(features.wasmThreads).toBe(true);
  });

  it('main-thread inferences match a real worker probe (atomicsWait, opfsSyncHandle)', async () => {
    const real = await probeInWorker();
    expect(features.atomicsWait).toBe(real.atomicsWait);
    expect(features.opfsSyncHandle).toBe(real.opfsSyncHandle);
  });

  it('every supported engine has OPFS, service workers, compression streams and module workers', () => {
    expect(features.opfs).toBe(true);
    expect(features.serviceWorker).toBe(true);
    expect(features.compressionStreams).toBe(true);
    expect(features.moduleWorkers).toBe(true);
  });
});
