import { describe, expect, it } from 'vitest';
import { FdTable, parseFlags } from '../../../src/vfs/fd-table';
import { KERNEL_CONTEXT } from '../../../src/vfs/memory-volume';
import { codeOf, makeVolume } from './helpers';

const enc = new TextEncoder();
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe('S2.2 FdTable (P2.T2.7, FR-2.9)', () => {
  it('opens from fd 3, reuses the lowest free fd, closes with EBADF on unknown fds', () => {
    const { vol } = makeVolume();
    const t = new FdTable(vol, KERNEL_CONTEXT);
    const a = t.open('/project/a', 'w');
    const b = t.open('/project/b', 'w');
    expect([a, b]).toEqual([3, 4]);
    t.close(a);
    expect(t.open('/project/c', 'w')).toBe(3);
    expect(codeOf(() => t.close(99))).toBe('EBADF');
    expect(codeOf(() => t.read(99, 1))).toBe('EBADF');
  });

  it('EMFILE at 1,024 descriptors including stdio', () => {
    const { vol } = makeVolume();
    vol.apply({ op: 'write', path: '/project/f', data: enc.encode('x') });
    const t = new FdTable(vol, KERNEL_CONTEXT);
    for (let i = 0; i < 1021; i++) t.open('/project/f', 'r');
    expect(t.size).toBe(1021);
    expect(codeOf(() => t.open('/project/f', 'r'))).toBe('EMFILE');
  });

  it('read/write with positions, append mode and flags', () => {
    const { vol } = makeVolume();
    const t = new FdTable(vol, KERNEL_CONTEXT);
    const fd = t.open('/project/f', 'w+');
    expect(t.write(fd, enc.encode('hello'))).toBe(5);
    t.write(fd, enc.encode('J'), 0);
    expect(dec(vol.readFile('/project/f'))).toBe('Jello');
    expect(dec(t.read(fd, 10, 0))).toBe('Jello');
    t.write(fd, enc.encode('!'));
    expect(dec(vol.readFile('/project/f'))).toBe('hello!'.replace('h', 'J'));
    const ap = t.open('/project/f', 'a');
    t.write(ap, enc.encode('?'), 0);
    expect(dec(vol.readFile('/project/f'))).toBe('Jello!?');
    expect(codeOf(() => t.read(ap, 1))).toBe('EBADF');
    const ro = t.open('/project/f', 'r');
    expect(codeOf(() => t.write(ro, enc.encode('x')))).toBe('EBADF');
    expect(dec(t.read(ro, 3))).toBe('Jel');
    expect(dec(t.read(ro, 3))).toBe('lo!');
    expect(t.read(ro, 3, 100).byteLength).toBe(0);
  });

  it('open errors: ENOENT for r, EEXIST for wx, EISDIR for writing a dir, w truncates', () => {
    const { vol } = makeVolume();
    const t = new FdTable(vol, KERNEL_CONTEXT);
    expect(codeOf(() => t.open('/project/missing', 'r'))).toBe('ENOENT');
    expect(codeOf(() => t.open('/project/x/y', 'w'))).toBe('ENOENT');
    vol.apply({ op: 'write', path: '/project/f', data: enc.encode('data') });
    expect(codeOf(() => t.open('/project/f', 'wx'))).toBe('EEXIST');
    expect(codeOf(() => t.open('/project', 'w'))).toBe('EISDIR');
    expect(codeOf(() => t.open('/project', 'r'))).toBe('ok');
    t.open('/project/f', 'w');
    expect(vol.readFile('/project/f').byteLength).toBe(0);
    expect(codeOf(() => parseFlags('q'))).toBe('EINVAL');
  });

  it('an fd tracks its inode across rename (and directory renames)', () => {
    const { vol } = makeVolume();
    const t = new FdTable(vol, KERNEL_CONTEXT);
    vol.apply({ op: 'mkdir', path: '/project/dir', recursive: false });
    const fd = t.open('/project/dir/f', 'w');
    vol.apply({ op: 'rename', from: '/project/dir/f', to: '/project/dir/g' });
    expect(t.get(fd).path).toBe('/project/dir/g');
    vol.apply({ op: 'rename', from: '/project/dir', to: '/project/moved' });
    expect(t.get(fd).path).toBe('/project/moved/g');
    t.write(fd, enc.encode('still here'));
    expect(dec(vol.readFile('/project/moved/g'))).toBe('still here');
    expect(t.fstat(fd).ino).toBe(vol.stat('/project/moved/g').ino);
  });

  it('an unlinked file stays readable and writable through its fd', () => {
    const { vol } = makeVolume();
    const t = new FdTable(vol, KERNEL_CONTEXT);
    const fd = t.open('/project/tmp', 'w+');
    t.write(fd, enc.encode('abc'));
    vol.apply({ op: 'rm', path: '/project/tmp', recursive: false, force: false });
    t.write(fd, enc.encode('d'));
    expect(dec(t.read(fd, 10, 0))).toBe('abcd');
    expect(vol.exists('/project/tmp')).toBe(false);
    expect(t.fstat(fd).nlink).toBe(0);
    t.closeAll();
    expect(t.size).toBe(0);
  });
});
