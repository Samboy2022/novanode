import { describe, expect, it } from 'vitest';
import { Logger } from '../../../src/shared/logger';
import { decodeSnapshot, encodeSnapshot } from '../../../src/vfs/binary-snapshot';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { exportTree, mountTree, treeToOps, type FileSystemTree } from '../../../src/vfs/tree';
import { codeOf, makeVolume } from './helpers';

const enc = new TextEncoder();
const opts = () => ({ budgetBytes: 64 * 1024 * 1024, logger: Logger.create() });

function project(): MemoryVolume {
  const { vol } = makeVolume();
  vol.applyBatch([
    { op: 'mkdir', path: '/project/src/components', recursive: true },
    { op: 'write', path: '/project/package.json', data: enc.encode('{"name":"app"}') },
    { op: 'write', path: '/project/src/App.tsx', data: enc.encode('export const App = () => <p>Hi</p>;\n') },
    { op: 'write', path: '/project/bin.dat', data: new Uint8Array([0, 255, 128, 1]) },
    { op: 'write', path: '/project/run.sh', data: enc.encode('#!/bin/sh\n'), mode: 0o755 },
    { op: 'write', path: '/project/empty', data: new Uint8Array(0) },
    { op: 'symlink', target: 'src/App.tsx', path: '/project/app-link' },
    { op: 'symlink', target: '/nowhere', path: '/project/dangling' },
    { op: 'mkdir', path: '/project/node_modules/react', recursive: true },
    { op: 'write', path: '/project/node_modules/react/index.js', data: enc.encode('module.exports = {}') },
    { op: 'mkdir', path: '/project/dist', recursive: true },
    { op: 'write', path: '/project/dist/index.html', data: enc.encode('<html>') },
    { op: 'write', path: '/home/user/.bashrc', data: enc.encode('export A=1\n') },
    { op: 'chmod', path: '/project/src', mode: 0o700 },
    { op: 'utimes', path: '/project/package.json', atimeMs: 1000, mtimeMs: 2000 },
  ]);
  return vol;
}

/** Everything a snapshot promises to keep: paths, kinds, modes, mtimes, contents, targets. */
function describeTree(vol: MemoryVolume, dir = '/'): unknown[] {
  const out: unknown[] = [];
  for (const d of vol.readdir(dir, true)) {
    const p = dir === '/' ? `/${d.name}` : `${dir}/${d.name}`;
    if (p === '/dev' || p === '/proc') continue;
    const st = vol.stat(p, { follow: false });
    const entry: Record<string, unknown> = { p, kind: st.kind, mode: st.mode, mtimeMs: st.mtimeMs };
    if (st.kind === 'file') entry.content = Array.from(vol.readFile(p));
    if (st.kind === 'symlink') entry.target = vol.readlink(p);
    out.push(entry);
    if (st.kind === 'dir') out.push(...describeTree(vol, p));
  }
  return out;
}

describe('S2.5 binary snapshots', () => {
  it('AC1: toSnapshot → fromSnapshot round-trips content, modes, mtimes and symlinks exactly', () => {
    const vol = project();
    const restored = MemoryVolume.fromSnapshot(vol.toSnapshot(), opts());
    expect(describeTree(restored)).toEqual(describeTree(vol));
    expect(restored.stat('/').mode).toBe(vol.stat('/').mode);
    expect(restored.stat('/project/run.sh').mode & 0o777).toBe(0o755);
    expect(restored.seq).toBe(vol.seq);
    expect(restored.usage()).toEqual(vol.usage());
    expect(restored.readdir('/dev')).toEqual(vol.readdir('/dev'));
  });

  it('AC1: the format is NNSN v1 with a JSON manifest and one transferable buffer', () => {
    const buf = project().toSnapshot();
    expect(buf).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(new Uint8Array(buf, 0, 4))).toBe('NNSN');
    expect(new DataView(buf).getUint16(4, true)).toBe(1);
    const { manifest } = decodeSnapshot(buf);
    expect(manifest.entries[0]).toMatchObject({ p: '/', k: 'd' });
    expect(manifest.entries.find((e) => e.p === '/project/app-link')).toMatchObject({ k: 'l', s: 'src/App.tsx' });
    expect(manifest.entries.some((e) => e.p.startsWith('/dev') || e.p.startsWith('/proc'))).toBe(false);
    expect(structuredClone(buf, { transfer: [buf] }).byteLength).toBeGreaterThan(0);
  });

  it('AC2: exclude omits subtrees at any depth and lists excluded dirs in lazyDirNames', () => {
    const vol = project();
    const buf = encodeSnapshot(vol, { exclude: ['node_modules', '.vite', 'dist'] });
    const { manifest } = decodeSnapshot(buf);
    expect(manifest.lazyDirNames).toEqual(['/project/dist', '/project/node_modules']);
    expect(manifest.entries.some((e) => e.p.includes('node_modules') || e.p.includes('/dist'))).toBe(false);
    const restored = MemoryVolume.fromSnapshot(buf, opts());
    expect(restored.exists('/project/node_modules')).toBe(false);
    expect(restored.exists('/project/src/App.tsx')).toBe(true);
    const filtered = decodeSnapshot(vol.toSnapshot((p) => !p.startsWith('/home'))).manifest;
    expect(filtered.entries.some((e) => e.p.startsWith('/home'))).toBe(false);
    expect(filtered.lazyDirNames).toEqual([]);
  });

  it('restored contents are views of the snapshot buffer, copied on first write', () => {
    const buf = project().toSnapshot();
    const restored = MemoryVolume.fromSnapshot(buf, opts());
    const view = restored.readFile('/project/package.json');
    expect(view.buffer).toBe(buf);
    const before = new Uint8Array(buf).slice();
    restored.apply({ op: 'write', path: '/project/package.json', data: enc.encode('{}'), flag: 'a' });
    restored.apply({ op: 'truncate', path: '/project/src/App.tsx', len: 3 });
    expect(new Uint8Array(buf)).toEqual(before);
    expect(new TextDecoder().decode(restored.readFile('/project/package.json'))).toBe('{"name":"app"}{}');
  });

  it('rejects malformed snapshots without crashing', () => {
    const good = project().toSnapshot();
    const bytes = new Uint8Array(good);
    const mutate = (fn: (b: Uint8Array) => void) => {
      const copy = bytes.slice();
      fn(copy);
      return copy.buffer;
    };
    const bad = [
      new ArrayBuffer(4),
      mutate((b) => (b[0] = 0x58)),
      mutate((b) => new DataView(b.buffer).setUint16(4, 9, true)),
      mutate((b) => new DataView(b.buffer).setUint32(8, 0xffffff, true)),
      mutate((b) => (b[13] = 0x7b)),
    ];
    for (const b of bad) expect(codeOf(() => decodeSnapshot(b))).toBe('ERR_INVALID_ARG_VALUE');
    expect(codeOf(() => decodeSnapshot(mutate((b) => new DataView(b.buffer).setUint16(6, 1, true))))).toBe('ERR_NOT_SUPPORTED');
    const evil = (entries: unknown[]) => {
      const m = enc.encode(JSON.stringify({ createdAt: 1, volumeSeq: 1, lazyDirNames: [], entries }));
      const out = new Uint8Array(12 + m.byteLength);
      out.set(enc.encode('NNSN'));
      new DataView(out.buffer).setUint16(4, 1, true);
      new DataView(out.buffer).setUint32(8, m.byteLength, true);
      out.set(m, 12);
      return out.buffer;
    };
    expect(codeOf(() => decodeSnapshot(evil([{ p: '/a/../etc', k: 'd', m: 0o40755, t: 1 }])))).toBe('ERR_INVALID_ARG_VALUE');
    expect(codeOf(() => decodeSnapshot(evil([{ p: '/a', k: 'f', m: 0o100644, t: 1, o: 0, n: 10 }])))).toBe('ERR_INVALID_ARG_VALUE');
    expect(codeOf(() => decodeSnapshot(evil([{ p: '/a', k: 'f', m: 0o40755, t: 1, o: 0, n: 0 }])))).toBe('ERR_INVALID_ARG_VALUE');
  });

  it('restoring over budget throws ENOSPC', () => {
    const vol = project();
    vol.apply({ op: 'write', path: '/project/big', data: new Uint8Array(2 * 1024 * 1024) });
    expect(codeOf(() => MemoryVolume.fromSnapshot(vol.toSnapshot(), { budgetBytes: 1024 * 1024, logger: Logger.create() }))).toBe('ENOSPC');
  });
});

describe('S2.5 tree mount/export (AC4)', () => {
  const tree: FileSystemTree = {
    'package.json': { file: { contents: '{"name":"app"}' } },
    src: {
      directory: {
        'main.tsx': { file: { contents: 'import "./index.css";\n' } },
        'index.css': { file: { contents: '@import "tailwindcss";\n' } },
        assets: { directory: { 'logo.bin': { file: { contents: new Uint8Array([0xff, 0xfe, 0x00]) } } } },
      },
    },
    'link-to-src': { file: { symlink: 'src' } },
    empty: { directory: {} },
  };

  it('mount accepts the WebContainers shape and export returns the same shape', () => {
    const { vol } = makeVolume();
    mountTree(vol, tree);
    expect(vol.realpath('/project/link-to-src/main.tsx')).toBe('/project/src/main.tsx');
    expect(exportTree(vol, '/project')).toEqual(tree);
  });

  it('mount is one atomic batch; a bad tree changes nothing', () => {
    const { vol } = makeVolume();
    const seq = vol.seq;
    expect(codeOf(() => mountTree(vol, { ok: { file: { contents: 'x' } }, 'a/b': { file: { contents: 'x' } } }))).toBe('ERR_INVALID_ARG_VALUE');
    expect(codeOf(() => mountTree(vol, { ok: { file: { contents: 'x' } }, '..': { directory: {} } }))).toBe('ERR_INVALID_ARG_VALUE');
    expect(vol.exists('/project/ok')).toBe(false);
    expect(vol.seq).toBe(seq);
    vol.apply({ op: 'write', path: '/project/file', data: enc.encode('x') });
    expect(codeOf(() => mountTree(vol, { a: { file: { contents: 'x' } } }, { at: '/project/file' }))).toBe('EEXIST');
    expect(vol.exists('/project/file/a')).toBe(false);
  });

  it('mount into an existing directory merges; export options control encoding and excludes', () => {
    const { vol } = makeVolume();
    mountTree(vol, tree);
    mountTree(vol, { src: { directory: { 'extra.ts': { file: { contents: 'x' } } } } });
    expect(vol.readdir('/project/src')).toContain('main.tsx');
    expect(vol.readdir('/project/src')).toContain('extra.ts');
    const bin = exportTree(vol, '/project/src/assets', { encoding: 'binary' });
    expect(bin['logo.bin']).toEqual({ file: { contents: new Uint8Array([0xff, 0xfe, 0x00]) } });
    expect(Object.keys(exportTree(vol, '/project', { exclude: ['src'] })).sort()).toEqual(['empty', 'link-to-src', 'package.json']);
    expect(treeToOps({}, '/x')).toEqual([{ op: 'mkdir', path: '/x', recursive: true }]);
  });
});
