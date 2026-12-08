import { describe, expect, it } from 'vitest';
import { Logger } from '../../../src/shared/logger';
import type { VfsOp } from '../../../src/shared/vfs-types';
import { MemoryVolume } from '../../../src/vfs/memory-volume';

describe('S2.5 snapshot performance (AC3)', () => {
  it('encodes a 50 MB project in < 300 ms', () => {
    const vol = new MemoryVolume({ budgetBytes: 512 * 1024 * 1024, logger: Logger.create() });
    // ~3,000 files like a real project + node_modules: mostly small files, a few large ones.
    const ops: VfsOp[] = [];
    let total = 0;
    for (let d = 0; d < 60; d++) {
      ops.push({ op: 'mkdir', path: `/project/node_modules/pkg${d}/lib`, recursive: true });
      for (let f = 0; f < 50; f++) {
        const size = f === 0 ? 650_000 : 4_000;
        const data = new Uint8Array(size).fill((d + f) & 0xff);
        ops.push({ op: 'write', path: `/project/node_modules/pkg${d}/lib/f${f}.js`, data });
        total += size;
      }
    }
    vol.applyBatch(ops);
    expect(total).toBeGreaterThanOrEqual(48 * 1024 * 1024);

    const runs: number[] = [];
    let size = 0;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      size = vol.toSnapshot().byteLength;
      runs.push(performance.now() - t0);
    }
    const best = Math.min(...runs);
    console.info(`[S2.5 AC3] encode ${(size / 1024 / 1024).toFixed(1)} MiB: best ${best.toFixed(1)} ms (runs ${runs.map((r) => r.toFixed(0)).join(', ')})`);
    expect(best).toBeLessThan(300);

    const t0 = performance.now();
    const restored = MemoryVolume.fromSnapshot(vol.toSnapshot(), { budgetBytes: 512 * 1024 * 1024, logger: Logger.create() });
    const decodeMs = performance.now() - t0;
    console.info(`[S2.5] decode: ${decodeMs.toFixed(1)} ms`);
    expect(restored.usage()).toEqual(vol.usage());
  });
});
