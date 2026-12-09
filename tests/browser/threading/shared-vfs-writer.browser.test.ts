import { describe, expect, inject, it } from 'vitest';
import { H, F, E, entryBase } from '../../../src/threading/shared-vfs-layout';
import { SharedVFSReader } from '../../../src/threading/shared-vfs-reader';
import { dec, enc, kernel } from './helpers';

describe.runIf(inject('isolated'))('S3.1 SharedVFS layout v2 writer', () => {
  it('AC1: entry fields match the volume after each op', () => {
    const { volume, controller } = kernel();
    const reader = new SharedVFSReader(controller.sab);
    const check = (path: string) => {
      const s = volume.stat(path, { follow: false });
      const e = reader.lookup(path, { follow: false })!;
      expect(e, path).not.toBeNull();
      expect(e.mode).toBe(s.mode);
      expect(e.inode).toBe(s.ino);
      expect(e.mtimeMs).toBe(s.mtimeMs);
      if (s.kind === 'file') expect(e.size).toBe(s.size);
      expect(e.kind).toBe(s.kind === 'chardev' ? 'file' : s.kind);
    };
    volume.apply({ op: 'mkdir', path: '/project/src', recursive: true });
    volume.apply({ op: 'write', path: '/project/src/a.txt', data: enc('hello') });
    check('/project/src/a.txt');
    check('/project/src');
    volume.apply({ op: 'write', path: '/project/src/a.txt', data: enc('!'), flag: 'a' });
    expect(dec(reader.readFile('/project/src/a.txt'))).toBe('hello!');
    check('/project/src/a.txt');
    volume.apply({ op: 'chmod', path: '/project/src/a.txt', mode: 0o755 });
    check('/project/src/a.txt');
    const flags = controller.current.flagsOf('/project/src/a.txt');
    expect(flags & F.EXEC).toBe(F.EXEC);
    volume.apply({ op: 'symlink', target: 'src/a.txt', path: '/project/link' });
    check('/project/link');
    expect(reader.readlink('/project/link')).toBe('src/a.txt');
    expect(dec(reader.readFile('/project/link'))).toBe('hello!');
    volume.apply({ op: 'rename', from: '/project/src', to: '/project/lib' });
    expect(reader.lookup('/project/src/a.txt')).toBeNull();
    check('/project/lib/a.txt');
    volume.apply({ op: 'link', existing: '/project/lib/a.txt', path: '/project/hard.txt' });
    volume.apply({ op: 'write', path: '/project/lib/a.txt', data: enc('new') });
    expect(dec(reader.readFile('/project/hard.txt'))).toBe('new');
    volume.apply({ op: 'rm', path: '/project/lib', recursive: true, force: false });
    expect(reader.exists('/project/lib')).toBe(false);
    expect(reader.exists('/project/lib/a.txt')).toBe(false);
    for (const p of ['/', '/tmp', '/home/user', '/usr/local/bin/node', '/dev/null']) check(p);
  });

  it('AC2: directory listings are name\\ttype\\n lines', () => {
    const { volume, controller } = kernel();
    volume.apply({ op: 'mkdir', path: '/project/d', recursive: false });
    volume.apply({ op: 'write', path: '/project/f.txt', data: enc('x') });
    volume.apply({ op: 'symlink', target: 'f.txt', path: '/project/l' });
    const img = controller.current;
    const idx = img.indexOf('/project');
    const v = img.views;
    const base = entryBase(idx);
    const off = v.u32[(base + E.CONTENT_OFFSET) >> 2]!;
    const len = v.u32[(base + E.CONTENT_LENGTH) >> 2]!;
    const start = v.sab.byteLength - v.stamps.byteLength - v.dataCapacity + off;
    expect(dec(v.u8.slice(start, start + len))).toBe('d\td\nf.txt\tf\nl\tl\n');
    expect(new SharedVFSReader(controller.sab).readdir('/project', true)).toEqual([
      { name: 'd', kind: 'dir' },
      { name: 'f.txt', kind: 'file' },
      { name: 'l', kind: 'symlink' },
    ]);
  });

  it('AC3: SEQ is odd only while mirroring; VOLUME_SEQ follows volume.seq', () => {
    const { volume, controller } = kernel();
    const img = controller.current;
    const seen: number[] = [];
    const put = img.put.bind(img);
    img.put = (...args) => {
      seen.push(Atomics.load(img.views.i32, H.SEQ));
      return put(...args);
    };
    for (let i = 0; i < 20; i++) volume.apply({ op: 'write', path: `/project/f${i}`, data: enc(String(i)) });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s % 2 === 1)).toBe(true);
    expect(Atomics.load(img.views.i32, H.SEQ) % 2).toBe(0);
    expect(Atomics.load(img.views.i32, H.VOLUME_SEQ)).toBe(volume.seq);
    expect(Atomics.load(img.views.i32, H.LAYOUT_VERSION)).toBe(2);
    expect(Atomics.load(img.views.i32, H.WRITER_LOCK)).toBe(0);
  });

  it('AC4: paths over 236 bytes use LONG_PATH', () => {
    const { volume, controller } = kernel();
    const dir = `/project/${'d'.repeat(200)}`;
    const file = `${dir}/${'f'.repeat(60)}.txt`;
    volume.apply({ op: 'mkdir', path: dir, recursive: false });
    volume.apply({ op: 'write', path: file, data: enc('long') });
    expect(controller.current.flagsOf(file) & F.LONG_PATH).toBe(F.LONG_PATH);
    expect(controller.current.flagsOf(dir) & F.LONG_PATH).toBe(0);
    expect(dec(new SharedVFSReader(controller.sab).readFile(file))).toBe('long');
  });

  it('hot set: node_modules files are metadata-only (LAZY) until promoted', () => {
    const { volume, controller } = kernel();
    volume.apply({ op: 'mkdir', path: '/project/node_modules/pkg', recursive: true });
    volume.apply({ op: 'write', path: '/project/node_modules/pkg/index.js', data: enc('module.exports = 1') });
    const reader = new SharedVFSReader(controller.sab);
    const e = reader.lookup('/project/node_modules/pkg/index.js')!;
    expect(e.lazy).toBe(true);
    expect(e.size).toBe(18);
    expect(() => reader.readFile('/project/node_modules/pkg/index.js')).toThrow(expect.objectContaining({ code: 'ERR_SYNC_UNAVAILABLE' }));
    expect(controller.promote('/project/node_modules/pkg/index.js')).toBe(true);
    expect(dec(reader.readFile('/project/node_modules/pkg/index.js'))).toBe('module.exports = 1');
  });
});
