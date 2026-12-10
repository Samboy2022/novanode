/**
 * S6.2 AC11: `fs.createReadStream` / `createWriteStream` (10 §4).
 *
 * These are the `fs` entry points real packages use for bulk data (tar extraction, static servers).
 * The tests check Node's observable contract: chunk sizes, `start`/`end` being **inclusive**, event
 * order (`open` → `data` → `end` → `close`), and that a write stream's data actually lands in the
 * kernel volume.
 */
import { describe, expect, it } from 'vitest';
import { Logger } from '../../../src/shared/logger';
import type { SyncCall } from '../../../src/shared/protocol';
import type { VfsOp } from '../../../src/shared/vfs-types';
import { FdTable } from '../../../src/vfs/fd-table';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SharedVFSReader } from '../../../src/threading/shared-vfs-reader';
import { VfsBridge } from '../../../src/threading/vfs-bridge';
import { WorkerVFS } from '../../../src/threading/worker-vfs';
import { FsCore } from '../../../src/polyfills/node/fs-core';
import { createFsBuiltin } from '../../../src/polyfills/node/fs';
import { FS_STREAM_CHUNK_BYTES } from '../../../src/polyfills/node/fs-streams';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

/** The same harness the `fs` suite uses: real volume + bridge + a `FdTable`-backed sync client. */
function setup() {
  const logger = Logger.create({ level: 'error' });
  const volume = new MemoryVolume({ budgetBytes: 32 * 1024 * 1024, logger });
  const controller = new SharedVFSController({ volume, logger, sizeMb: 64 });
  const bridge = new VfsBridge({ volume, logger, controller });
  const vfs = new WorkerVFS({ reader: new SharedVFSReader(controller.sab), cwd: '/project' });
  const fds = new FdTable(volume, { pid: 100, uid: 1000, umask: 0o022, cwd: '/project' });
  const ops: VfsOp[] = [];
  const sync = {
    ops,
    call(call: SyncCall): unknown {
      if (call.kind === 'vfs-op') {
        ops.push(call.op);
        return { seq: volume.apply(call.op).seq };
      }
      switch (call.kind) {
        case 'fd-open':
          return { fd: fds.open(call.path, call.flags as never, call.mode) };
        case 'fd-close':
          fds.close(call.fd);
          return { ok: true };
        case 'fd-read-all':
          return fds.readAll(call.fd);
        case 'fd-write':
          return { written: fds.write(call.fd, call.data, call.position) };
        case 'fd-truncate':
          fds.truncate(call.fd, call.len);
          return { ok: true };
        case 'fd-fstat':
          return fds.fstat(call.fd);
        case 'fd-path':
          return { path: fds.pathOf(call.fd) };
        default:
          return { seq: 0 };
      }
    },
  };
  const fs = createFsBuiltin({ vfs, sync: sync as never, cwd: () => '/project' });
  const core = new FsCore({ vfs, sync: sync as never, cwd: () => '/project' });
  return { volume, bridge, fs, core, ops };
}

/** Collects a readable into one buffer. */
function collect(stream: NodeJS.ReadableStream): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    stream.on('data', (chunk: Uint8Array) => {
      chunks.push(chunk);
      total += chunk.byteLength;
    });
    stream.on('end', () => {
      const out = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) {
        out.set(c, at);
        at += c.byteLength;
      }
      resolve(out);
    });
    stream.on('error', reject);
  });
}

describe('S6.2 AC11 fs streams', () => {
  it('createReadStream delivers the whole file in 64 KiB chunks with Node event order', async () => {
    const { fs, volume } = setup();
    // 200 KiB: three full chunks plus a remainder.
    const payload = new Uint8Array(200 * 1024);
    for (let i = 0; i < payload.byteLength; i++) payload[i] = i & 0xff;
    volume.apply({ op: 'write', path: '/project/big.bin', data: payload });

    const stream = (fs.createReadStream as (p: string) => NodeJS.ReadableStream)('/project/big.bin');
    const events: string[] = [];
    const chunks: number[] = [];
    stream.on('open', () => events.push('open'));
    stream.on('data', (c: Uint8Array) => chunks.push(c.byteLength));
    stream.on('end', () => events.push('end'));

    const out = await collect(stream);
    expect(out.byteLength).toBe(payload.byteLength);
    expect(out).toEqual(payload);
    // Chunks are the default size except the last.
    expect(chunks.slice(0, -1).every((n) => n === FS_STREAM_CHUNK_BYTES)).toBe(true);
    expect(chunks.at(-1)).toBeLessThanOrEqual(FS_STREAM_CHUNK_BYTES);
    expect(events[0]).toBe('open');
    expect(events).toContain('end');
  });

  it('start/end are inclusive byte offsets, as Node documents', async () => {
    const { fs, volume } = setup();
    volume.apply({ op: 'write', path: '/project/text.txt', data: enc('0123456789') });

    // Bytes 2..5 inclusive -> "2345".
    const mid = await collect((fs.createReadStream as (p: string, o: unknown) => NodeJS.ReadableStream)('/project/text.txt', { start: 2, end: 5 }));
    expect(dec(mid)).toBe('2345');

    // `start` beyond EOF yields nothing rather than throwing.
    const past = await collect((fs.createReadStream as (p: string, o: unknown) => NodeJS.ReadableStream)('/project/text.txt', { start: 50 }));
    expect(past.byteLength).toBe(0);
  });

  it('a missing file reports an error event, not a synchronous throw', async () => {
    const { fs } = setup();
    // Constructing the stream must not throw (callers attach handlers after).
    const stream = (fs.createReadStream as (p: string) => NodeJS.ReadableStream)('/project/missing.bin');
    await expect(collect(stream)).rejects.toThrow(/no such file/);
  });

  it('createWriteStream appends, and its bytes reach the kernel volume', async () => {
    const { fs, volume } = setup();
    volume.apply({ op: 'write', path: '/project/log.txt', data: enc('start\n') });

    const ws = (fs.createWriteStream as (p: string, o?: unknown) => NodeJS.WritableStream)('/project/log.txt', { flags: 'a' });
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('close', () => resolve());
      ws.write('one\n');
      ws.write('two\n');
      ws.end();
    });

    // The default flag is `a`, so the original content is preserved.
    expect(dec(volume.readFile('/project/log.txt'))).toBe('start\none\ntwo\n');
  });

  it('createWriteStream with flags w truncates once, then appends', async () => {
    const { fs, volume } = setup();
    volume.apply({ op: 'write', path: '/project/out.txt', data: enc('old') });

    const ws = (fs.createWriteStream as (p: string, o?: unknown) => NodeJS.WritableStream)('/project/out.txt', { flags: 'w' });
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('close', () => resolve());
      ws.write('new');
      ws.write('er');
      ws.end();
    });
    expect(dec(volume.readFile('/project/out.txt'))).toBe('newer');
  });

  it('a large write is buffered into few ops rather than one per call', async () => {
    const { fs, ops } = setup();
    const ws = (fs.createWriteStream as (p: string, o?: unknown) => NodeJS.WritableStream)('/project/many.txt', { flags: 'w' });
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('close', () => resolve());
      // 100 small writes: far fewer than 100 ops, because they are buffered to highWaterMark.
      for (let i = 0; i < 100; i++) ws.write(`${i},`);
      ws.end();
    });
    const writes = ops.filter((o) => o.op === 'write');
    expect(writes.length).toBeLessThan(10);
    expect(writes.length).toBeGreaterThan(0);
  });
});
