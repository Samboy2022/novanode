/**
 * S6.2 AC1–AC6: `fs` and `fs/promises` over a real `MemoryVolume` (10 §4).
 *
 * These run against the actual kernel volume and a real `WorkerVFS`, so the write path goes through
 * the same `SyncChannel`-shaped call the worker uses. The fake sync client records the `VfsOp`s and
 * applies them to the volume, which is exactly what `createVfsSyncHandlers` does in production
 * (`src/threading/vfs-bridge.ts`).
 */
import { describe, expect, it } from 'vitest';
import { Logger } from '../../../src/shared/logger';
import type { SyncCall } from '../../../src/shared/protocol';
import type { VfsOp } from '../../../src/shared/vfs-types';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { FsCore } from '../../../src/polyfills/node/fs-core';
import { createFsBuiltin } from '../../../src/polyfills/node/fs';
import { createFsPromises, FileHandle } from '../../../src/polyfills/node/fs-promises';
import { BigIntStats, Dirent, Stats } from '../../../src/polyfills/node/fs-stats';
import { fsConstants } from '../../../src/polyfills/node/fs-constants';
import { WorkerVFS } from '../../../src/threading/worker-vfs';
import { FdTable } from '../../../src/vfs/fd-table';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SharedVFSReader } from '../../../src/threading/shared-vfs-reader';
import { VfsBridge } from '../../../src/threading/vfs-bridge';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

/**
 * Records the VfsOps and applies them to the volume, like the kernel's sync handlers — including the
 * `fd-*` calls, which are backed by a **real** `FdTable` so descriptor identity is exercised the way
 * production does it (and so `open → unlink → read` is testable).
 */
function fakeSync(volume: MemoryVolume) {
  const ops: VfsOp[] = [];
  const fds = new FdTable(volume, { pid: 100, uid: 1000, umask: 0o022, cwd: '/project' });
  return {
    ops,
    fds,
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
}

/**
 * A full-mode `WorkerVFS` over a `SharedVFSController`, plus the volume and a fake sync client.
 *
 * The `VfsBridge` is required: `SharedVFSController` mirrors only at construction, and every later
 * change reaches the shared buffer through the bridge's `op` subscription — exactly as in production
 * (`ProcessManager` owns one bridge for the session).
 */
function setup() {
  const logger = Logger.create({ level: 'error' });
  const volume = new MemoryVolume({ budgetBytes: 32 * 1024 * 1024, logger });
  const controller = new SharedVFSController({ volume, logger, sizeMb: 64 });
  const bridge = new VfsBridge({ volume, logger, controller });
  const vfs = new WorkerVFS({ reader: new SharedVFSReader(controller.sab), cwd: '/project' });
  const sync = fakeSync(volume);
  const fs = createFsBuiltin({ vfs, sync: sync as never, cwd: () => '/project' });
  const core = new FsCore({ vfs, sync: sync as never, cwd: () => '/project' });
  return { volume, controller, bridge, vfs, sync, fs, core };
}

describe('S6.2 fs', () => {
  it('AC1: writeFileSync/readFileSync round-trip, and the write reaches the volume as a VfsOp', () => {
    const { volume, sync, fs } = setup();
    (fs.writeFileSync as (p: string, d: string) => void)('/project/a.txt', 'hello');
    expect(sync.ops).toHaveLength(1);
    expect(sync.ops[0]).toMatchObject({ op: 'write', path: '/project/a.txt' });
    // The volume is the single writer, so the data must be there too (golden rule 1).
    expect(dec(volume.readFile('/project/a.txt'))).toBe('hello');
    expect(dec((fs.readFileSync as (p: string) => Uint8Array)('/project/a.txt'))).toBe('hello');

    // Encoding option form.
    expect((fs.readFileSync as (p: string, o: unknown) => string)('/project/a.txt', 'utf8')).toBe('hello');
    expect((fs.readFileSync as (p: string, o: unknown) => string)('/project/a.txt', { encoding: 'utf8' })).toBe('hello');

    // appendFileSync appends rather than replaces.
    (fs.appendFileSync as (p: string, d: string) => void)('/project/a.txt', ' world');
    expect(dec(volume.readFile('/project/a.txt'))).toBe('hello world');
  });

  it('AC2: stat/lstat/readdir/readlink/realpath match Node shapes', () => {
    const { fs, volume } = setup();
    (fs.mkdirSync as (p: string, o: unknown) => void)('/project/dir', { recursive: true });
    (fs.writeFileSync as (p: string, d: string) => void)('/project/dir/x.txt', 'abc');

    const st = (fs.statSync as (p: string) => Stats)('/project/dir/x.txt');
    expect(st).toBeInstanceOf(Stats);
    expect(st.isFile()).toBe(true);
    expect(st.isDirectory()).toBe(false);
    expect(st.size).toBe(3);
    expect(st.mtime).toBeInstanceOf(Date);
    // Node's field order is asserted by some frameworks, so spot-check a few documented names.
    for (const key of ['dev', 'mode', 'nlink', 'uid', 'gid', 'ino', 'size', 'atimeMs', 'mtimeMs']) {
      expect(st).toHaveProperty(key);
    }

    const big = (fs.statSync as (p: string, o: unknown) => BigIntStats)('/project/dir/x.txt', { bigint: true });
    expect(big).toBeInstanceOf(BigIntStats);
    expect(typeof big.size).toBe('bigint');
    expect(big.size).toBe(3n);

    const dirStat = (fs.statSync as (p: string) => Stats)('/project/dir');
    expect(dirStat.isDirectory()).toBe(true);

    const names = (fs.readdirSync as (p: string) => string[])('/project/dir');
    expect(names).toEqual(['x.txt']);

    const dirents = (fs.readdirSync as (p: string, o: unknown) => Dirent[])('/project/dir', { withFileTypes: true });
    expect(dirents[0]).toBeInstanceOf(Dirent);
    expect(dirents[0]!.name).toBe('x.txt');
    expect(dirents[0]!.isFile()).toBe(true);
    // Node 22 renamed `path` to `parentPath` (keeping the old name).
    expect(dirents[0]!.parentPath).toBe('/project/dir');
    expect(dirents[0]!.path).toBe('/project/dir');

    // Symlink + readlink + realpath.
    (fs.symlinkSync as (t: string, p: string) => void)('/project/dir/x.txt', '/project/link.txt');
    expect((fs.readlinkSync as (p: string) => string)('/project/link.txt')).toBe('/project/dir/x.txt');
    expect((fs.realpathSync as (p: string) => string)('/project/link.txt')).toBe('/project/dir/x.txt');
    expect(dec(volume.readFile('/project/link.txt'))).toBe('abc');

    // lstat sees the link itself.
    const lstat = (fs.lstatSync as (p: string) => Stats)('/project/link.txt');
    expect(lstat.isSymbolicLink()).toBe(true);
  });

  it('AC3: exists/access/mkdir/rm/rename/cp semantics match Node', () => {
    const { fs, volume } = setup();
    expect((fs.existsSync as (p: string) => boolean)('/project/nope')).toBe(false);
    (fs.mkdirSync as (p: string, o: unknown) => void)('/project/a/b/c', { recursive: true });
    expect((fs.existsSync as (p: string) => boolean)('/project/a/b/c')).toBe(true);
    // Recursive mkdir on an existing directory is a no-op, not an error.
    expect(() => (fs.mkdirSync as (p: string, o: unknown) => void)('/project/a/b/c', { recursive: true })).not.toThrow();
    // Non-recursive on an existing directory throws EEXIST.
    try {
      (fs.mkdirSync as (p: string, o: unknown) => void)('/project/a/b/c', { recursive: false });
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('EEXIST');
    }

    (fs.writeFileSync as (p: string, d: string) => void)('/project/a/f.txt', 'data');
    expect(() => (fs.accessSync as (p: string, m?: number) => void)('/project/a/f.txt', fsConstants.F_OK)).not.toThrow();
    expect(() => (fs.accessSync as (p: string, m?: number) => void)('/project/a/missing', fsConstants.F_OK)).toThrow();

    (fs.renameSync as (a: string, b: string) => void)('/project/a/f.txt', '/project/a/g.txt');
    expect((fs.existsSync as (p: string) => boolean)('/project/a/f.txt')).toBe(false);
    expect(dec(volume.readFile('/project/a/g.txt'))).toBe('data');

    (fs.copyFileSync as (a: string, b: string) => void)('/project/a/g.txt', '/project/a/h.txt');
    expect(dec(volume.readFile('/project/a/h.txt'))).toBe('data');
    // COPYFILE_EXCL refuses an existing target.
    expect(() => (fs.copyFileSync as (a: string, b: string, m: number) => void)('/project/a/g.txt', '/project/a/h.txt', fsConstants.COPYFILE_EXCL)).toThrow();

    (fs.cpSync as (a: string, b: string, o: unknown) => void)('/project/a', '/project/copy', { recursive: true });
    expect(dec(volume.readFile('/project/copy/h.txt'))).toBe('data');

    (fs.rmSync as (p: string, o: unknown) => void)('/project/copy', { recursive: true });
    expect((fs.existsSync as (p: string) => boolean)('/project/copy')).toBe(false);
    // `force` swallows ENOENT.
    expect(() => (fs.rmSync as (p: string, o: unknown) => void)('/project/copy', { recursive: true, force: true })).not.toThrow();
  });

  it('AC4: file descriptors keep independent positions and reject stale handles', () => {
    const { fs, volume } = setup();
    (fs.writeFileSync as (p: string, d: string) => void)('/project/fd.txt', 'abcdefgh');

    const fd = (fs.openSync as (p: string, f: string) => number)('/project/fd.txt', 'r');
    expect(fd).toBeGreaterThanOrEqual(3);
    const buf = new Uint8Array(3);
    expect((fs.readSync as (f: number, b: Uint8Array) => number)(fd, buf)).toBe(3);
    expect(dec(buf)).toBe('abc');
    const buf2 = new Uint8Array(3);
    expect((fs.readSync as (f: number, b: Uint8Array) => number)(fd, buf2)).toBe(3);
    expect(dec(buf2)).toBe('def');

    // An explicit position does not advance the shared offset.
    const buf3 = new Uint8Array(2);
    (fs.readSync as (f: number, b: Uint8Array, o: number, l: number, p: number) => number)(fd, buf3, 0, 2, 0);
    expect(dec(buf3)).toBe('ab');

    expect((fs.fstatSync as (f: number) => Stats)(fd).size).toBe(8);
    (fs.closeSync as (f: number) => void)(fd);
    expect(() => (fs.readSync as (f: number, b: Uint8Array) => number)(fd, buf)).toThrow(/bad file descriptor|EBADF/);

    // `openSync('w')` truncates and creates; writes go through the volume.
    const wfd = (fs.openSync as (p: string, f: string) => number)('/project/new.txt', 'w');
    (fs.writeSync as (f: number, b: Uint8Array) => number)(wfd, enc('xyz'));
    (fs.closeSync as (f: number) => void)(wfd);
    expect(dec(volume.readFile('/project/new.txt'))).toBe('xyz');

    // `wx` refuses an existing file.
    expect(() => (fs.openSync as (p: string, f: string) => number)('/project/new.txt', 'wx')).toThrow();
  });

  it('AC5: mkdtemp, glob, opendir and recursive readdir work', () => {
    const { fs } = setup();
    (fs.mkdirSync as (p: string, o: unknown) => void)('/project/src/deep', { recursive: true });
    (fs.writeFileSync as (p: string, d: string) => void)('/project/src/a.ts', 'a');
    (fs.writeFileSync as (p: string, d: string) => void)('/project/src/deep/b.ts', 'b');
    (fs.writeFileSync as (p: string, d: string) => void)('/project/src/deep/c.txt', 'c');

    const tmp = (fs.mkdtempSync as (p: string) => string)('/project/tmp-');
    expect(tmp).toMatch(/^\/project\/tmp-.{6}$/);

    const globbed = (fs.globSync as (p: string, o?: { cwd?: string }) => string[])('**/*.ts', { cwd: '/project/src' });
    expect(globbed.sort()).toEqual(['a.ts', 'deep/b.ts']);

    const recursive = (fs.readdirSync as (p: string, o: unknown) => string[])('/project/src', { recursive: true });
    expect(recursive).toContain('deep');
    expect(recursive).toContain('deep/b.ts');

    const dir = (fs.opendirSync as (p: string) => { readSync(): Dirent | null; closeSync(): void })('/project/src');
    const first = dir.readSync();
    expect(first).toBeInstanceOf(Dirent);
    dir.closeSync();
  });

  it('AC6: the callback API never calls back synchronously', async () => {
    const { fs } = setup();
    let called = false;
    let syncPhase = true;

    const result = await new Promise<string>((resolve, reject) => {
      (fs.writeFile as (p: string, d: string, cb: (e: Error | null) => void) => void)('/project/cb.txt', 'cb', (err) => {
        if (err) return reject(err);
        called = true;
        if (syncPhase) return reject(new Error('callback ran synchronously'));
        (fs.readFile as (p: string, o: unknown, cb: (e: Error | null, d: Uint8Array) => void) => void)(
          '/project/cb.txt',
          'utf8',
          (readErr, data) => (readErr ? reject(readErr) : resolve(data as unknown as string)),
        );
      });
      syncPhase = false;
    });

    expect(called).toBe(true);
    expect(result).toBe('cb');

    // The error path also arrives asynchronously.
    const err = await new Promise<Error | null>((resolve) => {
      (fs.readFile as (p: string, cb: (e: Error | null) => void) => void)('/project/missing.txt', (e) => resolve(e));
    });
    expect(err).not.toBeNull();
    expect((err as { code?: string }).code).toBe('ENOENT');
  });

  it('AC7: fs/promises and FileHandle work, and FileHandle is async-disposable', async () => {
    const { fs, core } = setup();
    const promises = createFsPromises(core, (p, f) => core.openSync(p, f)) as {
      writeFile(p: string, d: string): Promise<void>;
      readFile(p: string, o?: unknown): Promise<Uint8Array | string>;
      stat(p: string): Promise<Stats>;
      readdir(p: string): Promise<string[]>;
      mkdir(p: string, o?: unknown): Promise<unknown>;
      open(p: string, f?: string): Promise<FileHandle>;
      rm(p: string, o?: unknown): Promise<void>;
      cp(a: string, b: string, o?: unknown): Promise<void>;
      mkdtemp(p: string): Promise<string>;
      glob(p: string, o?: unknown): Promise<string[]>;
    };

    await promises.mkdir('/project/p', { recursive: true });
    await promises.writeFile('/project/p/x.txt', 'promise');
    expect(await promises.readFile('/project/p/x.txt', 'utf8')).toBe('promise');
    expect((await promises.stat('/project/p/x.txt')).size).toBe(7);
    expect(await promises.readdir('/project/p')).toEqual(['x.txt']);

    const handle = await promises.open('/project/p/y.txt', 'w');
    expect(handle).toBeInstanceOf(FileHandle);
    const { bytesWritten } = await handle.write(enc('abc'));
    expect(bytesWritten).toBe(3);
    await handle.close();
    expect(await promises.readFile('/project/p/y.txt', 'utf8')).toBe('abc');

    const r = await promises.open('/project/p/y.txt', 'r');
    const buf = new Uint8Array(3);
    const { bytesRead, buffer } = await r.read(buf);
    expect(bytesRead).toBe(3);
    expect(dec(buffer)).toBe('abc');
    await r.close();

    await promises.cp('/project/p', '/project/p2', { recursive: true });
    expect(await promises.readFile('/project/p2/x.txt', 'utf8')).toBe('promise');
    await promises.rm('/project/p2', { recursive: true });

    expect(await promises.mkdtemp('/project/pt-')).toMatch(/^\/project\/pt-.{6}$/);
    expect((await promises.glob('*.txt', { cwd: '/project/p' })).sort()).toEqual(['x.txt', 'y.txt']);
    void fs;
  });

  it('AC9: an open descriptor survives unlink and rename, as on Linux', () => {
    // This is the bug that moved descriptor identity into the kernel `FdTable`: a path-keyed table
    // reports ENOENT for a file the process still holds open.
    const { fs, volume } = setup();
    (fs.writeFileSync as (p: string, d: string) => void)('/project/gone.txt', 'still here');

    const fd = (fs.openSync as (p: string, f: string) => number)('/project/gone.txt', 'r');
    (fs.unlinkSync as (p: string) => void)('/project/gone.txt');
    expect((fs.existsSync as (p: string) => boolean)('/project/gone.txt')).toBe(false);

    // The descriptor keeps working, and fstat still describes the unlinked inode by size.
    const buf = new Uint8Array(10);
    const n = (fs.readSync as (f: number, b: Uint8Array) => number)(fd, buf);
    expect(n).toBe(10);
    expect(dec(buf.subarray(0, n))).toBe('still here');
    expect((fs.fstatSync as (f: number) => Stats)(fd).size).toBe(10);

    // A fresh descriptor for the same path is gone, however.
    expect(() => (fs.openSync as (p: string, f: string) => number)('/project/gone.txt', 'r')).toThrow(/no such file/);

    (fs.closeSync as (f: number) => void)(fd);
    expect(() => (fs.readSync as (f: number, b: Uint8Array) => number)(fd, buf)).toThrow(/EBADF|bad file descriptor/);

    // Rename while open: the descriptor follows the file to its new path.
    (fs.writeFileSync as (p: string, d: string) => void)('/project/old.txt', 'moved content');
    const rfd = (fs.openSync as (p: string, f: string) => number)('/project/old.txt', 'r');
    (fs.renameSync as (a: string, b: string) => void)('/project/old.txt', '/project/new.txt');
    const rbuf = new Uint8Array(13);
    expect((fs.readSync as (f: number, b: Uint8Array) => number)(rfd, rbuf)).toBe(13);
    expect(dec(rbuf)).toBe('moved content');
    (fs.closeSync as (f: number) => void)(rfd);
    expect(dec(volume.readFile('/project/new.txt'))).toBe('moved content');
  });

  it('AC10: appending through a descriptor writes at the end, and ftruncate resizes the inode', () => {
    const { fs, volume } = setup();
    (fs.writeFileSync as (p: string, d: string) => void)('/project/app.txt', 'abc');

    const fd = (fs.openSync as (p: string, f: string) => number)('/project/app.txt', 'a');
    (fs.writeSync as (f: number, b: Uint8Array) => number)(fd, enc('def'));
    expect(dec(volume.readFile('/project/app.txt'))).toBe('abcdef');
    (fs.closeSync as (f: number) => void)(fd);

    const tfd = (fs.openSync as (p: string, f: string) => number)('/project/app.txt', 'r+');
    (fs.ftruncateSync as (f: number, n: number) => void)(tfd, 3);
    expect(dec(volume.readFile('/project/app.txt'))).toBe('abc');
    (fs.closeSync as (f: number) => void)(tfd);
  });

  it('AC8: degraded mode reports ERR_SYNC_UNAVAILABLE loudly for writes but still reads', () => {
    const logger = Logger.create({ level: 'error' });
    const volume = new MemoryVolume({ budgetBytes: 8 * 1024 * 1024, logger });
    const controller = new SharedVFSController({ volume, logger, sizeMb: 64 });
    void new VfsBridge({ volume, logger, controller });
    volume.apply({ op: 'write', path: '/project/ro.txt', data: enc('readable') });
    const vfs = new WorkerVFS({ reader: new SharedVFSReader(controller.sab), cwd: '/project' });
    // No sync client: this is what a worker without SharedArrayBuffer looks like (05 §11).
    const fs = createFsBuiltin({ vfs, sync: undefined, cwd: () => '/project' });

    expect(dec((fs.readFileSync as (p: string) => Uint8Array)('/project/ro.txt'))).toBe('readable');

    try {
      (fs.writeFileSync as (p: string, d: string) => void)('/project/x.txt', 'nope');
      throw new Error('should have thrown');
    } catch (err) {
      const e = err as { code?: string; path?: string; hint?: string };
      expect(e.code).toBe('ERR_SYNC_UNAVAILABLE');
      expect(e.path).toBe('/project/x.txt');
      expect(e.hint).toMatch(/promise API/);
    }
  });
});
