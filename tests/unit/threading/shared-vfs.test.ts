import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '../../../src/shared/logger';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { SharedVFSController, REMAP_RELEASE_MS } from '../../../src/threading/shared-vfs';
import { F, H, sharedVfsBytes } from '../../../src/threading/shared-vfs-layout';
import { SharedVFSReader, parseListing } from '../../../src/threading/shared-vfs-reader';
import { VfsBridge } from '../../../src/threading/vfs-bridge';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const MiB = 1024 * 1024;

function setup(opts: { autoCompact?: boolean; sizeMb?: number } = {}) {
  const logger = Logger.create({ level: 'error' });
  const volume = new MemoryVolume({ budgetBytes: 1024 * MiB, logger });
  const controller = new SharedVFSController({ volume, logger, sizeMb: opts.sizeMb ?? 64, autoCompact: opts.autoCompact ?? false });
  const bridge = new VfsBridge({ volume, logger, controller });
  const reader = new SharedVFSReader(controller.sab, logger);
  return { volume, controller, bridge, reader };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('S3.1/S3.2 SharedVFS (unit, Node)', () => {
  it('validates the buffer size', () => {
    expect(() => sharedVfsBytes(32)).toThrow(RangeError);
    expect(() => sharedVfsBytes(300)).toThrow(RangeError);
    expect(sharedVfsBytes(64)).toBe(64 * MiB);
  });

  it('mirrors files, dirs, symlinks and reads them back', () => {
    const { volume, reader, controller } = setup();
    volume.apply({ op: 'mkdir', path: '/project/a/b', recursive: true });
    volume.apply({ op: 'write', path: '/project/a/b/f.txt', data: enc('hi') });
    volume.apply({ op: 'symlink', target: '/project/a', path: '/project/la' });
    volume.apply({ op: 'symlink', target: 'b/f.txt', path: '/project/a/rel' });
    expect(dec(reader.readFile('/project/la/b/f.txt'))).toBe('hi');
    expect(dec(reader.readFile('/project/a/rel'))).toBe('hi');
    expect(dec(reader.readFile('/project/la/b/../b/./f.txt'))).toBe('hi');
    expect(reader.lookup('/project/la/b/f.txt')!.path).toBe('/project/a/b/f.txt');
    expect(reader.readdir('/project/a')).toEqual(['b', 'rel']);
    expect(reader.readdir('/project/a', true)).toEqual([
      { name: 'b', kind: 'dir' },
      { name: 'rel', kind: 'symlink' },
    ]);
    expect(reader.readlink('/project/la')).toBe('/project/a');
    expect(reader.stat('/project/la', { follow: false }).kind).toBe('symlink');
    expect(reader.stat('/project/la').kind).toBe('dir');
    expect(reader.exists('/project/nope')).toBe(false);
    expect(reader.volumeSeq).toBe(volume.seq);
    expect(reader.complete).toBe(true);
    expect(reader.retired).toBe(false);
    expect(reader.generation).toBe(0);
    expect(controller.stats().entries).toBeGreaterThan(10);
  });

  it('throws Node-shaped errors', () => {
    const { volume, reader } = setup();
    volume.apply({ op: 'write', path: '/project/f', data: enc('x') });
    volume.apply({ op: 'symlink', target: '/project/loop', path: '/project/loop' });
    expect(() => reader.readFile('/project/missing')).toThrow(expect.objectContaining({ code: 'ENOENT', syscall: 'open' }));
    expect(() => reader.readFile('/project')).toThrow(expect.objectContaining({ code: 'EISDIR' }));
    expect(() => reader.stat('/project/f/x')).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
    expect(() => reader.stat('/project/f/')).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
    expect(() => reader.stat('/project/loop')).toThrow(expect.objectContaining({ code: 'ELOOP' }));
    expect(() => reader.readdir('/project/f')).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
    expect(() => reader.readdir('/project/zz')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => reader.readlink('/project/f')).toThrow(expect.objectContaining({ code: 'EINVAL' }));
    expect(() => reader.readlink('/project/zz')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => reader.stat('/project/zz', { follow: false })).toThrow(expect.objectContaining({ code: 'ENOENT', syscall: 'lstat' }));
    expect(reader.lookup('/project/zz/deeper/x')).toBeNull();
    expect(reader.lookup('/')!.kind).toBe('dir');
    expect(reader.lookup('/project/..')!.path).toBe('/');
  });

  it('tracks renames, replacements, deletes and hard links', () => {
    const { volume, reader } = setup();
    volume.apply({ op: 'mkdir', path: '/project/d/e', recursive: true });
    volume.apply({ op: 'write', path: '/project/d/e/f', data: enc('1') });
    volume.apply({ op: 'rename', from: '/project/d', to: '/project/m' });
    expect(reader.exists('/project/d/e/f')).toBe(false);
    expect(dec(reader.readFile('/project/m/e/f'))).toBe('1');
    // dir replaced by a file of the same name
    volume.apply({ op: 'rm', path: '/project/m', recursive: true, force: false });
    volume.apply({ op: 'write', path: '/project/m', data: enc('file now') });
    expect(reader.exists('/project/m/e/f')).toBe(false);
    expect(dec(reader.readFile('/project/m'))).toBe('file now');
    volume.apply({ op: 'link', existing: '/project/m', path: '/project/h' });
    volume.apply({ op: 'truncate', path: '/project/h', len: 4 });
    expect(dec(reader.readFile('/project/m'))).toBe('file');
    volume.apply({ op: 'utimes', path: '/project/m', atimeMs: 1, mtimeMs: 12345 });
    expect(reader.stat('/project/m').mtimeMs).toBe(12345);
  });

  it('long paths, lazy node_modules and promotion', () => {
    const { volume, reader, controller } = setup();
    const long = `/project/${'x'.repeat(250)}`;
    volume.apply({ op: 'write', path: long, data: enc('L') });
    expect(controller.current.flagsOf(long) & F.LONG_PATH).toBeTruthy();
    expect(dec(reader.readFile(long))).toBe('L');
    volume.apply({ op: 'rm', path: long, recursive: false, force: false });
    expect(reader.exists(long)).toBe(false);
    volume.apply({ op: 'mkdir', path: '/project/node_modules/p', recursive: true });
    volume.apply({ op: 'write', path: '/project/node_modules/p/i.js', data: enc('lazy') });
    expect(controller.isLazyPath('/project/node_modules/p/i.js')).toBe(true);
    expect(controller.isLazyPath('/project/src/i.js')).toBe(false);
    expect(() => reader.readFile('/project/node_modules/p/i.js')).toThrow(expect.objectContaining({ code: 'ERR_SYNC_UNAVAILABLE' }));
    expect(controller.promote('/project/node_modules/p')).toBe(false);
    expect(controller.promote('/project/nope')).toBe(false);
    expect(controller.promote('/project/node_modules/p/i.js')).toBe(true);
    expect(controller.promote('/project/node_modules/p/i.js')).toBe(true); // already promoted
    expect(dec(reader.readFile('/project/node_modules/p/i.js'))).toBe('lazy');
    // promoted files keep their content mirrored when rewritten
    volume.apply({ op: 'write', path: '/project/node_modules/p/i.js', data: enc('v2') });
    expect(dec(reader.readFile('/project/node_modules/p/i.js'))).toBe('v2');
  });

  it('parses listings', () => {
    expect(parseListing(new Uint8Array(0))).toEqual([]);
    expect(parseListing(enc('a\tf\nb\td\nc\tl\n'))).toEqual([
      ['a', 'f'],
      ['b', 'd'],
      ['c', 'l'],
    ]);
  });
});

describe('S3.3 compaction (unit, Node)', () => {
  it('reclaims waste and tombstones, keeps data, and notifies via onRemap', async () => {
    const { volume, controller, reader } = setup();
    const remaps: number[] = [];
    controller.onRemap = (_sab, generation) => {
      remaps.push(generation);
      return 1;
    };
    for (let i = 0; i < 300; i++) volume.apply({ op: 'write', path: `/project/f${i}`, data: enc(String(i)) });
    for (let i = 0; i < 100; i++) volume.apply({ op: 'rm', path: `/project/f${i}`, recursive: false, force: false });
    expect(controller.stats().tombstones).toBe(100);
    const oldSab = controller.sab;
    await controller.compact();
    expect(remaps).toEqual([1]);
    expect(controller.sab).not.toBe(oldSab);
    expect(controller.stats().tombstones).toBe(0);
    expect(controller.stats().waste).toBeLessThan(4096); // only 8-byte alignment padding
    // old buffer is still mirrored until the ack
    volume.apply({ op: 'write', path: '/project/f200', data: enc('after') });
    expect(dec(reader.readFile('/project/f200'))).toBe('after');
    controller.ackRemap(1);
    expect(reader.retired).toBe(true);
    reader.remap(controller.sab);
    expect(reader.generation).toBe(1);
    expect(dec(reader.readFile('/project/f200'))).toBe('after');
    expect(reader.exists('/project/f0')).toBe(false);
    expect(controller.lastCompaction!.generation).toBe(1);
  });

  it('releases the old buffer after 2 s without acks', async () => {
    const { controller } = setup();
    controller.onRemap = () => 3;
    await controller.compact();
    vi.useFakeTimers();
    const old = new SharedVFSReader(controller.sab);
    const done = controller.compact();
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(old.retired).toBe(false);
    vi.advanceTimersByTime(REMAP_RELEASE_MS + 1);
    expect(old.retired).toBe(true);
    controller.dispose();
  });

  it('auto-compacts when waste exceeds 16 MiB', async () => {
    const { volume, controller } = setup({ autoCompact: true });
    const big = new Uint8Array(MiB);
    for (let i = 0; i < 18; i++) volume.apply({ op: 'write', path: '/project/big', data: big });
    expect(controller.needsCompaction()).toBe(true);
    for (let i = 0; i < 100 && controller.generation === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(controller.generation).toBe(1);
    controller.dispose();
  });

  it('stores LAZY when DATA is full, then recovers after compaction', async () => {
    const { volume, controller, reader } = setup();
    const chunk = new Uint8Array(10 * MiB).fill(1);
    for (let i = 0; i < 4; i++) volume.apply({ op: 'write', path: `/project/c${i}`, data: chunk });
    volume.apply({ op: 'rm', path: '/project/c0', recursive: false, force: false });
    volume.apply({ op: 'write', path: '/project/c9', data: chunk }); // no room until c0's bytes are reclaimed
    expect(controller.current.flagsOf('/project/c9') & F.LAZY).toBe(F.LAZY);
    expect(controller.needsCompaction()).toBe(true);
    await controller.compact();
    expect(controller.current.flagsOf('/project/c9') & F.LAZY).toBe(0);
    reader.remap(controller.sab);
    expect(reader.readFile('/project/c9').byteLength).toBe(10 * MiB);
  });

  it('evicts least-recently-read promoted node_modules files when DATA would stay full', async () => {
    const { volume, controller, reader } = setup();
    volume.apply({ op: 'mkdir', path: '/project/node_modules', recursive: false });
    for (const n of ['a', 'b', 'c', 'd']) {
      volume.apply({ op: 'write', path: `/project/node_modules/${n}`, data: new Uint8Array(11 * MiB) });
      controller.promote(`/project/node_modules/${n}`);
    }
    volume.apply({ op: 'write', path: '/project/tick', data: enc('t') });
    for (const n of ['b', 'c', 'd']) reader.readFile(`/project/node_modules/${n}`);
    await controller.compact();
    expect(controller.current.flagsOf('/project/node_modules/a') & F.LAZY).toBe(F.LAZY);
    expect(controller.lastCompaction!.evicted).toBe(1);
    expect(Atomics.load(controller.current.views.i32, H.GENERATION)).toBe(1);
  });
});
