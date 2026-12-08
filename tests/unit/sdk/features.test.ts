import { describe, expect, it } from 'vitest';
import { deriveMode, deriveRuntimeFeatures, detectFeatures, type FeatureProbes, type FeatureScope } from '../../../src/sdk/features';

class FakeSab {
  constructor(readonly n: number) {}
}

function isolatedScope(overrides: FeatureScope = {}): FeatureScope {
  return {
    crossOriginIsolated: true,
    SharedArrayBuffer: FakeSab,
    Atomics: { wait: () => 'ok' },
    WebAssembly: { Memory: class { buffer = new FakeSab(65536); } } as unknown as FeatureScope['WebAssembly'],
    navigator: { storage: { getDirectory: () => undefined }, serviceWorker: {} },
    FileSystemFileHandle: Object.assign(function FileSystemFileHandle() {}, { prototype: {} }) as unknown as FeatureScope['FileSystemFileHandle'],
    CompressionStream: class {},
    DecompressionStream: class {} as unknown as FeatureScope['DecompressionStream'],
    Worker: class {
      constructor(url: string, opts: { type?: string }) {
        void opts.type;
        if (url === 'http://[') throw new SyntaxError('bad url');
      }
      terminate() {}
    } as unknown as FeatureScope['Worker'],
    ...overrides,
  };
}

const KEYS: Array<keyof FeatureProbes> = [
  'sharedMemory', 'atomicsWait', 'wasmThreads', 'opfs', 'opfsSyncHandle', 'serviceWorker', 'compressionStreams', 'moduleWorkers',
];

describe('S1.5 detectFeatures (AC1)', () => {
  it('returns exactly the eight probes, all booleans', () => {
    const f = detectFeatures(isolatedScope());
    expect(Object.keys(f).sort()).toEqual([...KEYS].sort());
    for (const k of KEYS) expect(typeof f[k], k).toBe('boolean');
    expect(Object.values(f).every(Boolean)).toBe(true);
  });

  it('an empty scope yields all false and does not throw', () => {
    const f = detectFeatures({});
    for (const k of KEYS) expect(f[k], k).toBe(false);
  });

  it('a probe that throws is reported as false, not thrown', () => {
    const f = detectFeatures(
      isolatedScope({
        WebAssembly: { Memory: class { constructor() { throw new RangeError('no shared memory'); } } } as unknown as FeatureScope['WebAssembly'],
        DecompressionStream: class { constructor() { throw new TypeError('unsupported'); } } as unknown as FeatureScope['DecompressionStream'],
      }),
    );
    expect(f.wasmThreads).toBe(false);
    expect(f.compressionStreams).toBe(false);
    expect(f.sharedMemory).toBe(true);
  });

  it('moduleWorkers reads the type option without creating a worker', () => {
    let created = 0;
    const Worker = class {
      constructor(url: string, opts: { type?: string }) {
        void opts.type;
        if (url === 'http://[') throw new SyntaxError('bad url');
        created++;
      }
      terminate() {}
    } as unknown as FeatureScope['Worker'];
    expect(detectFeatures(isolatedScope({ Worker })).moduleWorkers).toBe(true);
    expect(created).toBe(0);
    const Legacy = class { constructor() { throw new SyntaxError('bad url'); } } as unknown as FeatureScope['Worker'];
    expect(detectFeatures(isolatedScope({ Worker: Legacy })).moduleWorkers).toBe(false);
  });
});

describe('S1.5 runtime modes (AC2)', () => {
  it('without isolation: sharedMemory false and mode degraded', () => {
    const f = detectFeatures(isolatedScope({ crossOriginIsolated: false }));
    expect(f.sharedMemory).toBe(false);
    expect(f.atomicsWait).toBe(false);
    expect(deriveMode(f)).toBe('degraded');
    expect(deriveRuntimeFeatures(f)).toMatchObject({ mode: 'degraded', syncSpawn: false, tailwindOxide: false, vite8: false });
  });

  it('with isolation: mode full and derived flags on', () => {
    const f = detectFeatures(isolatedScope());
    expect(deriveRuntimeFeatures(f)).toMatchObject({ mode: 'full', syncSpawn: true, tailwindOxide: true, vite8: true });
  });

  it('full mode without wasm threads keeps sync spawn but not Oxide/Vite 8', () => {
    const f = { ...detectFeatures(isolatedScope()), wasmThreads: false };
    expect(deriveRuntimeFeatures(f)).toMatchObject({ mode: 'full', syncSpawn: true, tailwindOxide: false, vite8: false });
  });
});

describe('S1.5 wasmThreads (AC3)', () => {
  it('is true only when a shared WebAssembly.Memory can be created', () => {
    expect(detectFeatures(isolatedScope()).wasmThreads).toBe(true);
    const notShared = { Memory: class { buffer = new ArrayBuffer(8); } } as unknown as FeatureScope['WebAssembly'];
    expect(detectFeatures(isolatedScope({ WebAssembly: notShared })).wasmThreads).toBe(false);
    expect(detectFeatures(isolatedScope({ WebAssembly: undefined })).wasmThreads).toBe(false);
  });
});
