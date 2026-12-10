import { describe, expect, inject, it } from 'vitest';
import { F, H } from '../../../src/threading/shared-vfs-layout';
import { SharedVFSReader } from '../../../src/threading/shared-vfs-reader';
import type { SharedVFSController } from '../../../src/threading/shared-vfs';
import { dec, enc, kernel, wrapWorker } from './helpers';
import { makePayload } from './payload';

const MiB = 1024 * 1024;

async function waitForGeneration(controller: SharedVFSController, generation: number, ms = 10_000): Promise<void> {
  const deadline = performance.now() + ms;
  while (controller.generation < generation || controller.compacting) {
    if (performance.now() > deadline) throw new Error(`no compaction to generation ${generation}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe.runIf(inject('isolated'))('S3.3 Compaction without blocking readers', () => {
  it('AC1: triggers when waste > 16 MiB', async () => {
    const { volume, controller } = kernel();
    const big = new Uint8Array(MiB).fill(7);
    for (let i = 0; i < 18; i++) volume.apply({ op: 'write', path: '/project/big.bin', data: big });
    await waitForGeneration(controller, 1);
    expect(controller.stats().waste).toBeLessThan(MiB);
    expect(new SharedVFSReader(controller.sab).readFile('/project/big.bin').byteLength).toBe(MiB);
  });

  it('AC1: triggers when tombstones > 25 % of entries', async () => {
    const { volume, controller } = kernel();
    volume.apply({ op: 'mkdir', path: '/project/j', recursive: false });
    for (let i = 0; i < 2000; i++) volume.apply({ op: 'write', path: `/project/j/f${i}`, data: enc('x') });
    expect(controller.generation).toBe(0);
    for (let i = 0; i < 600; i++) volume.apply({ op: 'rm', path: `/project/j/f${i}`, recursive: false, force: false });
    await waitForGeneration(controller, 1);
    expect(controller.stats().tombstones).toBe(0);
    const reader = new SharedVFSReader(controller.sab);
    expect(reader.exists('/project/j/f0')).toBe(false);
    expect(dec(reader.readFile('/project/j/f1999'))).toBe('x');
    expect(reader.readdir('/project/j').length).toBe(1400);
  });

  it('AC2 + AC3: readers never miss live files; slices ≤ 8 ms; workers switch after vfs-remap', async () => {
    const { volume, controller, bridge } = kernel();
    const FILES = 256;
    volume.apply({ op: 'mkdir', path: '/project/t', recursive: false });
    for (let i = 0; i < FILES; i++) volume.apply({ op: 'write', path: `/project/t/f${i}`, data: makePayload(i) });
    // Bulk so a compaction needs several slices.
    for (let d = 0; d < 20; d++) {
      volume.apply({ op: 'mkdir', path: `/project/bulk${d}`, recursive: false });
      for (let i = 0; i < 1000; i++) volume.apply({ op: 'write', path: `/project/bulk${d}/b${i}`, data: enc(`bulk ${d}/${i}`) });
    }
    await controller.compact(); // the synchronous setup filled DATA with listing churn
    const stop = new SharedArrayBuffer(4);
    // Last `vfs-remap` generation each reader acknowledged. The remap is a message, so the reader can
    // only switch buffers once its event loop gets a turn; polling this is deterministic, whereas a
    // fixed sleep is not (it flaked under full-suite load).
    const ackedBy = [0, 0, 0, 0];
    const readers = Array.from({ length: 4 }, (_, id) => {
      const w = wrapWorker(new Worker(new URL('./workers/reader.worker.ts', import.meta.url), { type: 'module' }));
      w.worker.addEventListener('message', (e) => {
        if ((e.data as { dbg?: unknown }).dbg) console.log('DBG', JSON.stringify((e.data as { dbg: unknown }).dbg));
        if (typeof (e.data as { ack?: number }).ack === 'number') {
          ackedBy[id] = (e.data as { ack: number }).ack;
          bridge.ackRemap((e.data as { ack: number }).ack);
        }
      });
      bridge.addWorker(id, w.worker);
      w.worker.postMessage({ cmd: 'torture', sab: controller.sab, stop, files: FILES, id });
      return w;
    });
    const results = readers.map(
      (r) =>
        new Promise<{ reads: number; torn: number; missing: number; lazy: number; generation: number }>((resolve) => {
          r.worker.addEventListener('message', (e) => {
            if ('reads' in (e.data as object)) resolve(e.data);
          });
        }),
    );
    let longest = 0;
    let version = FILES;
    for (let round = 0; round < 3; round++) {
      const done = controller.compact();
      // Keep writing while the compaction runs (its dirty replay must catch these).
      while (controller.compacting) {
        volume.apply({ op: 'write', path: `/project/t/f${version % FILES}`, data: makePayload(version) });
        version++;
        await new Promise((r) => setTimeout(r, 0));
      }
      await done;
      const lc = controller.lastCompaction!;
      // Each task is sized for ≤ 4 ms. GC pauses and a loaded test machine can still stretch a
      // few slices, so CI allows up to 10 % over budget (timing asserts are generous in CI, 04 S4.1);
      // the nightly perf job (BUILD-PLAN P13) enforces the real 8 ms budget.
      expect(lc.overBudget, JSON.stringify(lc)).toBeLessThanOrEqual(Math.max(1, Math.floor(lc.slices / 10)));
      expect(lc.swapMs).toBeLessThanOrEqual(8);
      longest = Math.max(longest, lc.slices > 1 ? lc.longestSliceMs : 0);
      expect(controller.lastCompaction!.slices).toBeGreaterThan(1);
    }
    await new Promise<void>((resolve, reject) => {
      // Deterministic settle: wait until all readers acknowledge the newest generation (the ack is
      // what the controller itself uses to retire the old buffer), with a generous timeout.
      const deadline = performance.now() + 10_000;
      const poll = (): void => {
        if (ackedBy.every((g) => g === controller.generation)) return resolve();
        if (performance.now() > deadline) {
          return reject(new Error(`readers did not ack generation ${controller.generation}: ${ackedBy.join(',')}`));
        }
        setTimeout(poll, 5);
      };
      poll();
    });
    Atomics.store(new Int32Array(stop), 0, 1);
    const out = await Promise.all(results);
    for (const r of readers) r.worker.terminate();
    expect(out.map((r) => r.missing)).toEqual([0, 0, 0, 0]);
    expect(out.map((r) => r.torn)).toEqual([0, 0, 0, 0]);
    expect(out.map((r) => r.lazy)).toEqual([0, 0, 0, 0]);
    expect(out.map((r) => r.generation)).toEqual(Array(4).fill(controller.generation));
    expect(controller.generation).toBeGreaterThanOrEqual(4);
    expect(longest).toBeGreaterThan(0);
    // Everything still reads back from the newest buffer.
    const reader = new SharedVFSReader(controller.sab);
    expect(dec(reader.readFile('/project/bulk19/b999'))).toBe('bulk 19/999');
  }, 60_000);

  it('AC4: when DATA is still full, least-recently-read node_modules contents become LAZY', async () => {
    const { volume, controller } = kernel({ autoCompact: false });
    const names = ['a', 'b', 'c', 'd'];
    volume.apply({ op: 'mkdir', path: '/project/node_modules', recursive: false });
    for (const n of names) {
      volume.apply({ op: 'write', path: `/project/node_modules/${n}.bin`, data: new Uint8Array(11 * MiB).fill(n.charCodeAt(0)) });
      expect(controller.promote(`/project/node_modules/${n}.bin`)).toBe(true);
    }
    volume.apply({ op: 'write', path: '/project/tick', data: enc('advance READ_CLOCK') });
    const reader = new SharedVFSReader(controller.sab);
    for (const n of ['b', 'c', 'd']) reader.readFile(`/project/node_modules/${n}.bin`);
    await controller.compact();
    const img = controller.current;
    expect(img.flagsOf('/project/node_modules/a.bin') & F.LAZY).toBe(F.LAZY);
    for (const n of ['b', 'c', 'd']) expect(img.flagsOf(`/project/node_modules/${n}.bin`) & F.LAZY).toBe(0);
    expect(controller.lastCompaction!.evicted).toBe(1);
    // Metadata kept: stat still works, size is real.
    const r2 = new SharedVFSReader(controller.sab);
    expect(r2.stat('/project/node_modules/a.bin').size).toBe(11 * MiB);
    expect(Atomics.load(img.views.i32, H.GENERATION)).toBe(1);
  });
});
