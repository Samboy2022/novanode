import { describe, expect, it } from 'vitest';
import { NODE_OVERHEAD_BYTES } from '../../../src/shared/constants';
import { Logger } from '../../../src/shared/logger';
import { MemoryVolume, budgetBytesFromMb, type MemoryPressure } from '../../../src/vfs/memory-volume';
import { codeOf, makeVolume } from './helpers';

const MiB = 1024 * 1024;
const bytes = (n: number) => new Uint8Array(n);

describe('S2.4 budgets', () => {
  it('AC1: a write beyond the budget throws ENOSPC with the ERR_MEMORY_BUDGET hint and writes nothing', () => {
    const { vol } = makeVolume({ budgetBytes: 10 * MiB });
    vol.apply({ op: 'write', path: '/project/a.bin', data: bytes(6 * MiB) });
    const before = vol.usage();
    const seq = vol.seq;
    let err: unknown;
    try {
      vol.apply({ op: 'write', path: '/project/b.bin', data: bytes(5 * MiB) });
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({
      code: 'ENOSPC',
      syscall: 'write',
      path: '/project/b.bin',
      message: "ENOSPC: no space left on device, write '/project/b.bin'",
      hint: 'Delete files or raise memoryBudgetMb.',
    });
    expect(vol.exists('/project/b.bin')).toBe(false);
    expect(vol.usage()).toEqual(before);
    expect(vol.seq).toBe(seq);
  });

  it('AC1: overwriting or appending past the budget keeps the old content', () => {
    const { vol } = makeVolume({ budgetBytes: 10 * MiB });
    vol.apply({ op: 'write', path: '/project/a.bin', data: bytes(4 * MiB).fill(7) });
    expect(codeOf(() => vol.apply({ op: 'write', path: '/project/a.bin', data: bytes(4 * MiB), flag: 'a' }))).toBe('ok');
    expect(codeOf(() => vol.apply({ op: 'write', path: '/project/a.bin', data: bytes(3 * MiB), flag: 'a' }))).toBe('ENOSPC');
    expect(vol.readFile('/project/a.bin').byteLength).toBe(8 * MiB);
    expect(vol.readFile('/project/a.bin')[0]).toBe(7);
  });

  it('AC1: a batch that ends over budget is rolled back entirely; one that ends under is fine', () => {
    const { vol } = makeVolume({ budgetBytes: 10 * MiB });
    const seq = vol.seq;
    expect(
      codeOf(() =>
        vol.applyBatch([
          { op: 'write', path: '/project/1', data: bytes(4 * MiB) },
          { op: 'write', path: '/project/2', data: bytes(4 * MiB) },
          { op: 'write', path: '/project/3', data: bytes(4 * MiB) },
        ]),
      ),
    ).toBe('ENOSPC');
    expect(vol.exists('/project/1')).toBe(false);
    expect(vol.seq).toBe(seq);
    // Temporarily over budget mid-batch, but under at the end: allowed (budget is checked at commit).
    vol.applyBatch([
      { op: 'write', path: '/project/1', data: bytes(9 * MiB) },
      { op: 'write', path: '/project/1', data: bytes(1 * MiB) },
      { op: 'write', path: '/project/2', data: bytes(2 * MiB) },
    ]);
    expect(vol.usage().bytes).toBeLessThan(10 * MiB);
  });

  it('AC2: crossing 80 % emits exactly one memory-pressure until usage drops below 70 %', () => {
    const { vol } = makeVolume({ budgetBytes: 10 * MiB });
    const events: MemoryPressure[] = [];
    vol.on('memory-pressure', (p) => events.push(p));
    vol.apply({ op: 'write', path: '/project/a', data: bytes(7 * MiB) }); // ~70 %
    expect(events).toHaveLength(0);
    vol.apply({ op: 'write', path: '/project/b', data: bytes(1 * MiB) }); // ~80 %
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ budgetBytes: 10 * MiB });
    expect(events[0]!.ratio).toBeGreaterThanOrEqual(0.8);
    vol.apply({ op: 'write', path: '/project/c', data: bytes(1 * MiB) }); // ~90 %
    vol.apply({ op: 'rm', path: '/project/c', recursive: false, force: false }); // ~80 %
    vol.apply({ op: 'rm', path: '/project/b', recursive: false, force: false }); // ~70 %, not below
    vol.apply({ op: 'write', path: '/project/b', data: bytes(1 * MiB) }); // ~80 % again
    expect(events).toHaveLength(1);
    vol.apply({ op: 'truncate', path: '/project/a', len: 5 * MiB }); // ~60 % → re-armed
    vol.apply({ op: 'write', path: '/project/c', data: bytes(2 * MiB) }); // ~80 %
    expect(events).toHaveLength(2);
  });

  it('AC3: usage() is exact after creates, hard links and deletes', () => {
    const { vol } = makeVolume();
    const base = vol.usage();
    vol.applyBatch([
      { op: 'mkdir', path: '/project/d/e', recursive: true },
      { op: 'write', path: '/project/d/e/f', data: bytes(1000) },
      { op: 'write', path: '/project/g', data: bytes(24) },
      { op: 'symlink', target: 'g', path: '/project/s' },
      { op: 'link', existing: '/project/g', path: '/project/h' },
    ]);
    expect(vol.usage()).toEqual({
      bytes: base.bytes + 1024 + 5 * NODE_OVERHEAD_BYTES,
      files: base.files + 2,
      dirs: base.dirs + 2,
      symlinks: base.symlinks + 1,
    });
    vol.apply({ op: 'rm', path: '/project/d', recursive: true, force: false });
    vol.apply({ op: 'rm', path: '/project/g', recursive: false, force: false });
    expect(vol.usage()).toEqual({ bytes: base.bytes + 24 + 2 * NODE_OVERHEAD_BYTES, files: base.files + 1, dirs: base.dirs, symlinks: base.symlinks + 1 });
    vol.applyBatch([
      { op: 'rm', path: '/project/h', recursive: false, force: false },
      { op: 'rm', path: '/project/s', recursive: false, force: false },
    ]);
    expect(vol.usage()).toEqual(base);
  });

  it('business rule 9: default 512 MiB, never above 2,048 MiB', () => {
    expect(budgetBytesFromMb()).toBe(512 * MiB);
    expect(budgetBytesFromMb(2048)).toBe(2048 * MiB);
    expect(() => budgetBytesFromMb(2049)).toThrow(/may not exceed 2048 MiB/);
    expect(() => budgetBytesFromMb(0)).toThrow(RangeError);
    expect(() => new MemoryVolume({ budgetBytes: 2049 * MiB, logger: Logger.create() })).toThrow(RangeError);
  });
});
