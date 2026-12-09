import { describe, expect, it } from 'vitest';
import { SLOT_PAYLOAD_BYTES } from '../../../src/shared/constants';
import { Logger } from '../../../src/shared/logger';
import type { WorkerToKernel } from '../../../src/shared/protocol';
import { ProcessControl, PC } from '../../../src/threading/process-control';
import {
  FL,
  FREE_HEAD,
  S,
  SyncChannelController,
  W,
  createSyncChannelBuffer,
  payloadOffset,
  slotWord,
} from '../../../src/threading/sync-channel';
import { SyncChannelClient } from '../../../src/threading/sync-channel-client';

const logger = Logger.create({ level: 'error' });
const enc = (s: string) => new TextEncoder().encode(s);

/** Writes a final reply frame into a slot, as the kernel would (single frame). */
function reply(sab: SharedArrayBuffer, handle: number, status: number, flags: number, bytes: Uint8Array) {
  const i32 = new Int32Array(sab);
  const slot = handle & 0xffff;
  new Uint8Array(sab).set(bytes, payloadOffset(slot));
  i32[slotWord(slot, W.LENGTH)] = bytes.byteLength;
  i32[slotWord(slot, W.FLAGS)] = flags | FL.LAST;
  Atomics.store(i32, slotWord(slot, W.STATUS), status);
}

describe('S3.4 SyncChannel (unit, Node)', () => {
  it('client: JSON, binary and error replies; slot is released', () => {
    const sab = createSyncChannelBuffer();
    let next: { status: number; flags: number; bytes: Uint8Array } = { status: S.COMPLETE, flags: FL.JSON, bytes: enc('{"seq":7}') };
    const posted: WorkerToKernel[] = [];
    const client = new SyncChannelClient(sab, {
      pid: 42,
      post: (m) => {
        posted.push(m);
        if (m.type === 'sync-call') reply(sab, m.handle, next.status, next.flags, next.bytes);
      },
    });
    expect(client.call({ kind: 'vfs-op', op: { op: 'rmdir', path: '/a' } })).toEqual({ seq: 7 });
    next = { status: S.COMPLETE, flags: FL.BINARY, bytes: new Uint8Array([1, 2, 3]) };
    expect(client.call({ kind: 'resolve-lazy-sync', path: '/x' })).toEqual(new Uint8Array([1, 2, 3]));
    next = { status: S.ERROR, flags: FL.JSON, bytes: enc(JSON.stringify({ code: 'ENOENT', message: 'x', syscall: 'open', path: '/x' })) };
    expect(() => client.call({ kind: 'resolve-lazy-sync', path: '/x' })).toThrow(expect.objectContaining({ code: 'ENOENT', path: '/x' }));
    expect(posted[0]).toMatchObject({ type: 'sync-call', pid: 42 });
    // All 64 slots are free again.
    const handles = Array.from({ length: 64 }, () => client.acquire(0));
    expect(new Set(handles.map((h) => h & 0xffff)).size).toBe(64);
    expect(() => client.acquire(10)).toThrow(expect.objectContaining({ code: 'EAGAIN' }));
    for (const h of handles) client.release(h);
    expect(Atomics.load(new Int32Array(sab), FREE_HEAD)).not.toBe(-1);
  });

  it('client: times out with ETIMEDOUT and frees the slot; interrupt gives EINTR', () => {
    const sab = createSyncChannelBuffer();
    const client = new SyncChannelClient(sab, { pid: 1, post: () => {} });
    expect(() => client.call({ kind: 'vfs-op', op: { op: 'rmdir', path: '/a' } }, { timeoutMs: 20 })).toThrow(
      expect.objectContaining({ code: 'ETIMEDOUT', syscall: 'vfs-op' }),
    );
    let polls = 0;
    const interruptible = new SyncChannelClient(sab, { pid: 1, post: () => {}, interrupted: () => ++polls > 2 });
    expect(() => interruptible.call({ kind: 'spawn-sync', command: 'x', args: [], opts: {} })).toThrow(expect.objectContaining({ code: 'EINTR' }));
    const all = Array.from({ length: 64 }, () => client.acquire(0));
    expect(all).toHaveLength(64);
  });

  it('client: a post failure releases the slot', () => {
    const sab = createSyncChannelBuffer();
    const client = new SyncChannelClient(sab, {
      pid: 1,
      post: () => {
        throw new Error('port closed');
      },
    });
    for (let i = 0; i < 70; i++) expect(() => client.call({ kind: 'stdin-read-sync', maxBytes: 1 })).toThrow('port closed');
  });

  it('controller: answers, chunks large replies, drops stale handles, rejects unknown calls', async () => {
    const big = new Uint8Array(SLOT_PAYLOAD_BYTES * 3 + 5).map((_, i) => i & 255);
    const controller = new SyncChannelController({
      logger,
      handlers: { 'vfs-op': () => ({ ok: true }), 'resolve-lazy-sync': () => big, 'vfs-write': () => Promise.reject(Object.assign(new Error('nope'), { errno: -2 })) },
    });
    const i32 = new Int32Array(controller.sab);
    const u8 = new Uint8Array(controller.sab);
    const client = new SyncChannelClient(controller.sab, { pid: 2, post: () => {} });
    const start = () => {
      const h = client.acquire(0);
      Atomics.store(i32, slotWord(h & 0xffff, W.HANDLE), h);
      Atomics.store(i32, slotWord(h & 0xffff, W.STATUS), S.PENDING);
      return h;
    };
    // JSON
    let h = start();
    await controller.handle({ pid: 2, handle: h, call: { kind: 'vfs-op', op: { op: 'rmdir', path: '/a' } } });
    expect(i32[slotWord(h & 0xffff, W.STATUS)]).toBe(S.COMPLETE);
    client.release(h);
    // Chunked binary: act as the worker, re-arming after each chunk.
    h = start();
    const slot = h & 0xffff;
    const done = controller.handle({ pid: 2, handle: h, call: { kind: 'resolve-lazy-sync', path: '/x' } });
    const parts: number[] = [];
    for (;;) {
      await new Promise((r) => setTimeout(r, 0));
      const st = Atomics.load(i32, slotWord(slot, W.STATUS));
      if (st === S.CHUNK || st === S.COMPLETE) {
        const len = i32[slotWord(slot, W.LENGTH)]!;
        parts.push(...u8.slice(payloadOffset(slot), payloadOffset(slot) + len));
        if (st === S.COMPLETE) break;
        Atomics.store(i32, slotWord(slot, W.STATUS), S.PENDING);
        Atomics.notify(i32, slotWord(slot, W.STATUS));
      }
    }
    await done;
    expect(new Uint8Array(parts)).toEqual(big);
    client.release(h);
    // Error reply carries errno in CODE.
    h = start();
    await controller.handle({ pid: 2, handle: h, call: { kind: 'vfs-write', path: '/a', data: new Uint8Array(0) } });
    expect(i32[slotWord(h & 0xffff, W.STATUS)]).toBe(S.ERROR);
    expect(i32[slotWord(h & 0xffff, W.CODE)]).toBe(-2);
    client.release(h);
    // Unknown call → ERR_NOT_SUPPORTED.
    h = start();
    await controller.handle({ pid: 2, handle: h, call: { kind: 'watch-register', path: '/', recursive: true, persistent: true } });
    const len = i32[slotWord(h & 0xffff, W.LENGTH)]!;
    expect(JSON.parse(new TextDecoder().decode(u8.slice(payloadOffset(h & 0xffff), payloadOffset(h & 0xffff) + len)))).toMatchObject({
      code: 'ERR_NOT_SUPPORTED',
    });
    client.release(h);
    // Stale / invalid handles.
    await controller.handle({ pid: 2, handle: h, call: { kind: 'vfs-op', op: { op: 'rmdir', path: '/a' } } });
    expect(controller.isCurrent(-1)).toBe(false);
    expect(controller.isCurrent(999)).toBe(false);
    expect(controller.staleDropped).toBe(1);
  });

  it('controller: gives up when the worker never consumes a chunk', async () => {
    const controller = new SyncChannelController({
      logger,
      chunkTimeoutMs: 30,
      handlers: { 'resolve-lazy-sync': () => new Uint8Array(SLOT_PAYLOAD_BYTES + 1) },
    });
    const i32 = new Int32Array(controller.sab);
    const client = new SyncChannelClient(controller.sab, { pid: 2, post: () => {} });
    const h = client.acquire(0);
    Atomics.store(i32, slotWord(h & 0xffff, W.HANDLE), h);
    Atomics.store(i32, slotWord(h & 0xffff, W.STATUS), S.PENDING);
    await controller.handle({ pid: 2, handle: h, call: { kind: 'resolve-lazy-sync', path: '/x' } });
    expect(i32[slotWord(h & 0xffff, W.STATUS)]).toBe(S.CHUNK);
  });
});

describe('P3.T4.6 ProcessControl', () => {
  it('interrupt, stdin readiness and size', () => {
    const kernelSide = new ProcessControl(undefined, { cols: 120, rows: 40 });
    const workerSide = new ProcessControl(kernelSide.sab);
    expect(kernelSide.sab.byteLength).toBe(4096);
    expect([workerSide.cols, workerSide.rows]).toEqual([120, 40]);
    expect(workerSide.interrupted).toBe(false);
    kernelSide.interrupt();
    expect(workerSide.interrupted).toBe(true);
    expect(workerSide.takeInterrupt()).toBe(true);
    expect(workerSide.takeInterrupt()).toBe(false);
    kernelSide.signalStdin();
    expect(Atomics.load(workerSide.view, PC.STDIN_READY)).toBe(1);
    kernelSide.resize(80, 24);
    expect([workerSide.cols, workerSide.rows]).toEqual([80, 24]);
  });
});
