import { describe, expect, inject, it } from 'vitest';
import { SharedVFSReader } from '../../../src/threading/shared-vfs-reader';
import { WorkerVFS } from '../../../src/threading/worker-vfs';
import { dec, enc, kernel, wrapWorker } from './helpers';
import { makePayload } from './payload';

const newReader = () => new Worker(new URL('./workers/reader.worker.ts', import.meta.url), { type: 'module' });

describe.runIf(inject('isolated'))('S3.2 SharedVFSReader with seqlock consistency', () => {
  it('AC1: a worker reads kernel-written bytes without any postMessage', async () => {
    const { volume, controller } = kernel();
    volume.apply({ op: 'write', path: '/project/a.txt', data: enc('from the kernel') });
    const { worker, next } = wrapWorker(newReader());
    worker.postMessage({ cmd: 'read-once', sab: controller.sab, path: '/project/a.txt' });
    const r = await next<{ text: string; postsDuringRead: number }>();
    worker.terminate();
    expect(r.text).toBe('from the kernel');
    expect(r.postsDuringRead).toBe(0);
  });

  it('AC2: 1 writer, 8 readers, 100k ops — zero torn reads (includes compactions)', async () => {
    const { volume, controller, bridge } = kernel();
    const FILES = 256;
    volume.apply({ op: 'mkdir', path: '/project/t', recursive: false });
    for (let i = 0; i < FILES; i++) volume.apply({ op: 'write', path: `/project/t/f${i}`, data: makePayload(i) });
    const stop = new SharedArrayBuffer(4);
    const readers = Array.from({ length: 8 }, (_, id) => {
      const w = wrapWorker(newReader());
      w.worker.addEventListener('message', (e) => {
        if ((e.data as { dbg?: unknown }).dbg) console.log('DBG', JSON.stringify((e.data as { dbg: unknown }).dbg));
        if (typeof (e.data as { ack?: number }).ack === 'number') bridge.ackRemap((e.data as { ack: number }).ack);
      });
      bridge.addWorker(id, w.worker);
      w.worker.postMessage({ cmd: 'torture', sab: controller.sab, stop, files: FILES, id });
      return w;
    });
    const results = readers.map(
      (r) =>
        new Promise<{ reads: number; torn: number; missing: number; retries: number; generation: number }>((resolve) => {
          r.worker.addEventListener('message', (e) => {
            if ('reads' in (e.data as object)) resolve(e.data);
          });
        }),
    );
    let version = FILES;
    for (let op = 0; op < 100_000; op++) {
      volume.apply({ op: 'write', path: `/project/t/f${op % FILES}`, data: makePayload(version++) });
      if (op % 1000 === 999) await new Promise((r) => setTimeout(r, 0));
    }
    await controller.compact();
    Atomics.store(new Int32Array(stop), 0, 1);
    const out = await Promise.all(results);
    for (const r of readers) r.worker.terminate();
    const total = out.reduce((n, r) => n + r.reads, 0);
    expect(total).toBeGreaterThan(8 * 200);
    expect(out.map((r) => r.torn)).toEqual(Array(8).fill(0));
    expect(out.map((r) => r.missing)).toEqual(Array(8).fill(0));
    expect(controller.generation).toBeGreaterThan(0); // waste > 16 MiB forced at least one compaction
  }, 120_000);

  it('AC3: ENOENT only after the overlay and lazy dirs were checked', () => {
    const { volume, controller } = kernel();
    const reader = new SharedVFSReader(controller.sab);
    const calls: string[] = [];
    const sync = {
      call: (c: { kind: string; path: string }) => {
        calls.push(c.path);
        return enc(`kernel:${c.path}`);
      },
    };
    const vfs = new WorkerVFS({ reader, sync: sync as never });
    // Own write not mirrored yet → overlay answers.
    vfs.recordWrite('/project/mine.txt', enc('own write'));
    expect(dec(vfs.readFile('/project/mine.txt'))).toBe('own write');
    // Lazy node_modules content → kernel resolves it.
    volume.apply({ op: 'mkdir', path: '/project/node_modules/p', recursive: true });
    volume.apply({ op: 'write', path: '/project/node_modules/p/i.js', data: enc('x') });
    expect(dec(vfs.readFile('/project/node_modules/p/i.js'))).toBe('kernel:/project/node_modules/p/i.js');
    // A real miss with a complete mirror → ENOENT without asking the kernel.
    expect(() => vfs.readFile('/project/nope.txt')).toThrow(expect.objectContaining({ code: 'ENOENT', syscall: 'open' }));
    expect(calls).toEqual(['/project/node_modules/p/i.js']);
    // Overlay entry dropped once the kernel seq passes it.
    vfs.ack('/project/mine.txt', volume.seq);
    expect(vfs.overlaySize).toBe(0);
  });
});
