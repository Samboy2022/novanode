import { describe, expect, it } from 'vitest';
import { Logger } from '../../../src/shared/logger';
import type { KernelToWorker } from '../../../src/shared/protocol';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { LazyFsClient, LazyFsServer } from '../../../src/threading/lazy-fs';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SharedVFSReader } from '../../../src/threading/shared-vfs-reader';
import { SnapshotView } from '../../../src/threading/snapshot-view';
import { createVfsSyncHandlers, VfsBridge, VFS_SYNC_MAX_FILE_BYTES } from '../../../src/threading/vfs-bridge';
import { WorkerVFS } from '../../../src/threading/worker-vfs';

const logger = Logger.create({ level: 'error' });
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

function volumeWithProject() {
  const volume = new MemoryVolume({ budgetBytes: 512 * 1024 * 1024, logger });
  volume.apply({ op: 'mkdir', path: '/project/src', recursive: true });
  volume.apply({ op: 'write', path: '/project/src/a.js', data: enc('A') });
  volume.apply({ op: 'symlink', target: 'src', path: '/project/s' });
  volume.apply({ op: 'mkdir', path: '/project/node_modules/dep', recursive: true });
  volume.apply({ op: 'write', path: '/project/node_modules/dep/i.js', data: enc('DEP') });
  return volume;
}

/** Degraded worker view connected to a kernel over a real MessageChannel. */
function degraded(volume: MemoryVolume) {
  const server = new LazyFsServer({ volume, logger });
  const ch = new MessageChannel();
  server.attach(ch.port1 as unknown as MessagePort, 100);
  const lazy = new LazyFsClient(ch.port2 as unknown as MessagePort);
  const view = new SnapshotView(volume.toSnapshot({ exclude: ['node_modules'] }));
  const vfs = new WorkerVFS({ snapshot: view, lazy });
  const messages: KernelToWorker[] = [];
  const bridge = new VfsBridge({ volume, logger });
  bridge.addWorker(100, { postMessage: (m) => messages.push(m) });
  return { vfs, lazy, view, bridge, messages, close: () => (lazy.close(), ch.port1.close()) };
}

describe('S3.5 degraded WorkerVFS + LazyFs (unit, Node)', () => {
  it('reads the snapshot synchronously, lazy dirs asynchronously', async () => {
    const volume = volumeWithProject();
    const { vfs, lazy, close } = degraded(volume);
    expect(vfs.mode).toBe('degraded');
    expect(dec(vfs.readFile('/project/src/a.js'))).toBe('A');
    expect(dec(vfs.readFile('s/a.js'))).toBe('A'); // relative to cwd, through a symlink
    expect(vfs.readlink('/project/s')).toBe('src');
    expect(vfs.readdir('/project').map((d) => d.name)).toEqual(['node_modules', 's', 'src']);
    expect(vfs.stat('/project/src').kind).toBe('dir');
    expect(vfs.stat('/project/s', false).kind).toBe('symlink');
    expect(vfs.exists('/project/nope')).toBe(false);
    expect(() => vfs.readFile('/project/node_modules/dep/i.js')).toThrow(expect.objectContaining({ code: 'ERR_SYNC_UNAVAILABLE' }));
    expect(() => vfs.readdir('/project/node_modules')).toThrow(expect.objectContaining({ code: 'ERR_SYNC_UNAVAILABLE' }));
    expect(() => vfs.stat('/project/node_modules/dep')).toThrow(expect.objectContaining({ code: 'ERR_SYNC_UNAVAILABLE' }));
    expect(dec(await vfs.readFileAsync('/project/node_modules/dep/i.js'))).toBe('DEP');
    expect((await vfs.statAsync('/project/node_modules/dep')).kind).toBe('dir');
    expect((await vfs.readdirAsync('/project/node_modules')).map((d) => d.name)).toEqual(['dep']);
    expect(dec(vfs.readFile('/project/node_modules/dep/i.js'))).toBe('DEP');
    expect(vfs.stat('/project/node_modules/dep').kind).toBe('dir');
    expect(vfs.readdir('/project/node_modules').map((d) => d.name)).toEqual(['dep']);
    expect(lazy.requests).toBe(3);
    await expect(vfs.readFileAsync('/project/node_modules/zz')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(vfs.readFileAsync('/project/zz')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(() => vfs.readFile('/project/src')).toThrow(expect.objectContaining({ code: 'EISDIR' }));
    expect(() => vfs.readdir('/project/src/a.js')).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
    expect(() => vfs.readlink('/project/src')).toThrow(expect.objectContaining({ code: 'EINVAL' }));
    expect(() => vfs.readlink('/project/zz')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => vfs.readdir('/project/zz')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    close();
  });

  it('applies degraded vfs-sync records: writes, dirs, symlinks, deletes, big files, renames', async () => {
    const volume = volumeWithProject();
    const { vfs, bridge, messages, lazy, close } = degraded(volume);
    await vfs.readFileAsync('/project/node_modules/dep/i.js');
    volume.apply({ op: 'write', path: '/project/src/a.js', data: enc('A2') });
    volume.apply({ op: 'mkdir', path: '/project/src/sub', recursive: false });
    volume.apply({ op: 'symlink', target: 'a.js', path: '/project/src/link' });
    volume.apply({ op: 'write', path: '/project/big', data: new Uint8Array(VFS_SYNC_MAX_FILE_BYTES + 1) });
    volume.apply({ op: 'write', path: '/project/node_modules/dep/i.js', data: enc('DEP2') });
    bridge.flush();
    expect(messages).toHaveLength(1);
    const msg = messages[0]!;
    expect(msg.type).toBe('vfs-sync');
    vfs.onKernelMessage(msg);
    expect(dec(vfs.readFile('/project/src/a.js'))).toBe('A2');
    expect(dec(vfs.readFile('/project/src/link'))).toBe('A2');
    expect(vfs.stat('/project/src/sub').kind).toBe('dir');
    expect(vfs.stat('/project/big').size).toBe(VFS_SYNC_MAX_FILE_BYTES + 1);
    expect(() => vfs.readFile('/project/big')).toThrow(expect.objectContaining({ code: 'ERR_SYNC_UNAVAILABLE' }));
    expect(lazy.cachedData('/project/node_modules/dep/i.js')).toBeUndefined(); // invalidated
    volume.apply({ op: 'rename', from: '/project/src', to: '/project/lib' });
    volume.apply({ op: 'rm', path: '/project/big', recursive: false, force: false });
    await Promise.resolve();
    vfs.onKernelMessage(messages[1]!);
    expect(dec(vfs.readFile('/project/lib/a.js'))).toBe('A2');
    expect(vfs.exists('/project/src/a.js')).toBe(false);
    expect(vfs.exists('/project/big')).toBe(false);
    expect(vfs.onKernelMessage({ type: 'stdin', eof: true })).toBe(false);
    bridge.removeWorker(100);
    bridge.dispose();
    close();
  });

  it('overlay: own writes win until the kernel seq passes them', () => {
    const volume = volumeWithProject();
    const { vfs, close } = degraded(volume);
    vfs.recordWrite('/project/src/a.js', enc('mine'));
    vfs.recordMkdir('/project/newdir');
    vfs.recordRemove('/project/s');
    expect(dec(vfs.readFile('/project/src/a.js'))).toBe('mine');
    expect(vfs.stat('/project/newdir').kind).toBe('dir');
    expect(() => vfs.readFile('/project/newdir')).toThrow(expect.objectContaining({ code: 'EISDIR' }));
    expect(() => vfs.stat('/project/s')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => vfs.readFile('/project/s')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => vfs.readdir('/project/s')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => vfs.readdir('/project/src/a.js')).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
    expect(vfs.readdir('/project').map((d) => d.name)).toEqual(['newdir', 'node_modules', 'src']);
    expect(vfs.readdir('/project/newdir')).toEqual([]);
    expect(vfs.overlaySize).toBe(3);
    vfs.ack('/project/src/a.js', volume.seq + 5);
    expect(vfs.overlaySize).toBe(3); // kernel has not reached that seq yet
    vfs.onKernelMessage({ type: 'vfs-sync', seq: volume.seq + 5, paths: [] });
    expect(vfs.overlaySize).toBe(2);
    close();
  });

  it('LazyFsServer answers every request kind and reports errors', () => {
    const volume = volumeWithProject();
    const server = new LazyFsServer({ volume, logger });
    expect(server.handle({ type: 'lazy-stat', id: 1, path: '/project/s', follow: false })).toMatchObject({ stat: { kind: 'symlink' }, path: '/project/s' });
    expect(server.handle({ type: 'lazy-stat', id: 2, path: '/project/s', follow: true })).toMatchObject({ stat: { kind: 'dir' }, path: '/project/src' });
    expect(server.handle({ type: 'lazy-readdir', id: 3, path: '/project/s' })).toMatchObject({ entries: [{ name: 'a.js', kind: 'file' }] });
    expect(server.handle({ type: 'lazy-read', id: 4, path: '/project/nope' })).toMatchObject({ error: { code: 'ENOENT' } });
    const detach = server.attach({ onmessage: null, postMessage: () => {} }, 1);
    detach();
  });

  it('WorkerVFS requires a reader or a snapshot', () => {
    expect(() => new WorkerVFS({})).toThrow(TypeError);
  });
});

describe('S3.2/S3.5 full-mode WorkerVFS (unit, Node)', () => {
  function full() {
    const volume = volumeWithProject();
    const controller = new SharedVFSController({ volume, logger, sizeMb: 64, autoCompact: false });
    const bridge = new VfsBridge({ volume, logger, controller });
    const handlers = createVfsSyncHandlers({ volume, controller });
    const acks: number[] = [];
    const sync = {
      call: (c: { kind: 'resolve-lazy-sync'; path: string }) => handlers['resolve-lazy-sync']!(c, { pid: 100 }),
    };
    const reader = new SharedVFSReader(controller.sab);
    const vfs = new WorkerVFS({ reader, sync: sync as never, ackRemap: (g) => acks.push(g) });
    return { volume, controller, bridge, handlers, vfs, acks, reader };
  }

  it('reads through SharedVFS and resolves lazy content via the kernel (promotion)', () => {
    const { vfs, controller } = full();
    expect(vfs.mode).toBe('full');
    expect(dec(vfs.readFile('/project/s/a.js'))).toBe('A');
    expect(vfs.stat('/project/src/a.js')).toMatchObject({ kind: 'file', size: 1 });
    expect(vfs.stat('/dev/null').kind).toBe('chardev');
    expect(vfs.readdir('/project/src').map((d) => d.name)).toEqual(['a.js']);
    expect(vfs.readlink('/project/s')).toBe('src');
    expect(dec(vfs.readFile('/project/node_modules/dep/i.js'))).toBe('DEP');
    expect(controller.current.flagsOf('/project/node_modules/dep/i.js') & 16).toBe(0); // promoted
    expect(() => vfs.readFile('/project/nope')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => vfs.readFile('/project/src')).toThrow(expect.objectContaining({ code: 'EISDIR' }));
    expect(() => vfs.stat('/project/nope')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => vfs.readdir('/project/nope')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => vfs.readdir('/project/src/a.js')).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
  });

  it('handles vfs-remap and acknowledges it', async () => {
    const { vfs, controller, acks, bridge } = full();
    const sent: KernelToWorker[] = [];
    bridge.addWorker(1, { postMessage: (m) => sent.push(m) });
    await controller.compact();
    const remap = sent.find((m) => m.type === 'vfs-remap')!;
    expect(vfs.onKernelMessage(remap)).toBe(true);
    expect(acks).toEqual([1]);
    bridge.ackRemap(1);
    expect(dec(vfs.readFile('/project/src/a.js'))).toBe('A');
  });

  it('sync handlers: vfs-write, vfs-op and byte fallback', () => {
    const { handlers, volume } = full();
    expect(handlers['vfs-write']!({ kind: 'vfs-write', path: '/project/w', data: enc('w'), flag: 'w', mode: 0o600 }, { pid: 5 })).toEqual({
      seq: volume.seq,
    });
    expect(handlers['vfs-op']!({ kind: 'vfs-op', op: { op: 'mkdir', path: '/project/x/y', recursive: true } }, { pid: 5 })).toMatchObject({
      created: '/project/x',
    });
    expect(handlers['vfs-op']!({ kind: 'vfs-op', op: { op: 'rename', from: '/project/w', to: '/project/w2' } }, { pid: 5 })).toMatchObject({
      renamed: { from: '/project/w', to: '/project/w2' },
    });
    const noShared = createVfsSyncHandlers({ volume });
    expect(dec(noShared['resolve-lazy-sync']!({ kind: 'resolve-lazy-sync', path: '/project/w2' }, { pid: 5 }) as Uint8Array)).toBe('w');
  });

  it('without a sync client a lazy read is ERR_SYNC_UNAVAILABLE', () => {
    const volume = volumeWithProject();
    const controller = new SharedVFSController({ volume, logger, sizeMb: 64, autoCompact: false });
    new VfsBridge({ volume, logger, controller });
    const vfs = new WorkerVFS({ reader: new SharedVFSReader(controller.sab) });
    expect(() => vfs.readFile('/project/node_modules/dep/i.js')).toThrow(expect.objectContaining({ code: 'ERR_SYNC_UNAVAILABLE' }));
  });
});
