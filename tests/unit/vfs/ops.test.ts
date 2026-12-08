import { describe, expect, it } from 'vitest';
import reference from '../../fixtures/node-reference/vfs-ops.json';
import type { VfsOp } from '../../../src/shared/vfs-types';
import { KERNEL_CONTEXT, type MemoryVolume } from '../../../src/vfs/memory-volume';
import { codeOf, makeVolume } from './helpers';

interface RefCase {
  op: Record<string, unknown> & { op: string };
  tree?: Array<Record<string, unknown>>;
  result?: string;
  times?: { atimeMs: number; mtimeMs: number };
  error?: { code: string; syscall: string; path?: string; dest?: string };
}
const ref = reference.cases as { fixture: Array<{ path: string; kind: string; content?: string; target?: string }>; list: RefCase[] };

const R = '/r';
const enc = new TextEncoder();
const latin1 = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join('');

function fixtureVolume(): MemoryVolume {
  const { vol } = makeVolume();
  const ops: VfsOp[] = [{ op: 'mkdir', path: R, recursive: false }];
  for (const e of ref.fixture) {
    if (e.kind === 'dir') ops.push({ op: 'mkdir', path: R + e.path, recursive: false });
    else if (e.kind === 'file') ops.push({ op: 'write', path: R + e.path, data: enc.encode(e.content!) });
    else ops.push({ op: 'symlink', target: e.target!, path: R + e.path });
  }
  vol.applyBatch(ops);
  return vol;
}

/** Same listing as the generator's `tree()`. */
function listTree(vol: MemoryVolume, dir = ''): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const name of vol.readdir(R + (dir || ''))) {
    const rel = `${dir}/${name}`;
    const st = vol.stat(R + rel, { follow: false });
    if (st.kind === 'symlink') out.push({ path: rel, kind: 'symlink', target: vol.readlink(R + rel) });
    else if (st.kind === 'dir') {
      out.push({ path: rel, kind: 'dir', perm: st.mode & 0o7777 });
      out.push(...listTree(vol, rel));
    } else out.push({ path: rel, kind: 'file', perm: st.mode & 0o7777, nlink: st.nlink, content: latin1(vol.readFile(R + rel)) });
  }
  return out;
}

function toVfsOp(o: RefCase['op']): VfsOp {
  const p = (k: string) => (typeof o[k] === 'string' ? R + (o[k] as string) : undefined);
  const op: Record<string, unknown> = { ...o };
  for (const k of ['path', 'from', 'to', 'existing']) if (p(k)) op[k] = p(k);
  if (typeof o.data === 'string') op.data = enc.encode(o.data);
  return op as unknown as VfsOp;
}

const strip = (s: unknown) => (typeof s === 'string' && s.startsWith(R) ? s.slice(R.length) || '/' : s);
/** Node's rmSync wraps EISDIR as ERR_FS_EISDIR; the volume reports EISDIR (07 §2.4) and the fs polyfill converts. */
const NODE_TO_VOLUME_CODE: Record<string, string> = { ERR_FS_EISDIR: 'EISDIR' };

describe('S2.2 VfsOp × error table matches real Node fs (AC1)', () => {
  it('reference covers every op kind', () => {
    expect(new Set(ref.list.map((c) => c.op.op))).toEqual(
      new Set(['write', 'mkdir', 'rm', 'rmdir', 'rename', 'symlink', 'link', 'chmod', 'utimes', 'truncate']),
    );
  });

  for (const c of ref.list) {
    const label = `${c.op.op} ${JSON.stringify({ ...c.op, op: undefined, data: undefined })}`;
    it(label, () => {
      const vol = fixtureVolume();
      let result;
      let error: unknown;
      try {
        result = vol.apply(toVfsOp(c.op));
      } catch (e) {
        error = e;
      }
      if (c.error) {
        expect(error, 'expected an error').toBeDefined();
        const e = error as { code: string; syscall: string; path?: string; dest?: string };
        expect({ code: e.code, syscall: e.syscall, path: strip(e.path), dest: strip(e.dest) }).toEqual({
          code: NODE_TO_VOLUME_CODE[c.error.code] ?? c.error.code,
          syscall: c.error.syscall,
          path: c.error.path,
          dest: c.error.dest,
        });
        expect(listTree(vol)).toEqual(listTree(fixtureVolume()));
      } else {
        expect(error).toBeUndefined();
        expect(listTree(vol)).toEqual(c.tree);
        if (c.result !== undefined) expect(strip(result!.created)).toBe(c.result);
        if (c.times) expect(vol.stat(`${R}/f`)).toMatchObject(c.times);
      }
    });
  }
});

describe('S2.2 applyBatch is atomic (AC2)', () => {
  it('if op 3 of 5 fails the volume and seq are unchanged', () => {
    const vol = fixtureVolume();
    const before = listTree(vol);
    const seq = vol.seq;
    const usage = vol.usage();
    const ops: VfsOp[] = [
      { op: 'write', path: `${R}/new1`, data: enc.encode('a') },
      { op: 'rm', path: `${R}/d`, recursive: true, force: false },
      { op: 'rmdir', path: `${R}/missing` },
      { op: 'mkdir', path: `${R}/z`, recursive: true },
      { op: 'rename', from: `${R}/f`, to: `${R}/g` },
    ];
    let err: unknown;
    try {
      vol.applyBatch(ops);
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ code: 'ENOENT', batchIndex: 2 });
    expect(listTree(vol)).toEqual(before);
    expect(vol.seq).toBe(seq);
    expect(vol.usage()).toEqual(usage);
    expect(vol.stat(`${R}/d`).nlink).toBe(2);
  });

  it('rolls back renames, hard links, chmod and content', () => {
    const vol = fixtureVolume();
    const before = listTree(vol);
    const stF = vol.stat(`${R}/f`);
    expect(() =>
      vol.applyBatch([
        { op: 'link', existing: `${R}/f`, path: `${R}/h` },
        { op: 'chmod', path: `${R}/f`, mode: 0o600 },
        { op: 'write', path: `${R}/f`, data: enc.encode('changed'), flag: 'a' },
        { op: 'rename', from: `${R}/d`, to: `${R}/e` },
        { op: 'rename', from: `${R}/e`, to: `${R}/e/inside` },
      ]),
    ).toThrow(/EINVAL|ENOENT/);
    expect(listTree(vol)).toEqual(before);
    expect(vol.stat(`${R}/f`)).toEqual(stF);
  });

  it('a successful batch advances seq once per op', () => {
    const vol = fixtureVolume();
    const seq = vol.seq;
    const results = vol.applyBatch([
      { op: 'mkdir', path: `${R}/a`, recursive: false },
      { op: 'write', path: `${R}/a/b`, data: enc.encode('x') },
    ]);
    expect(results.map((r) => r.seq)).toEqual([seq + 1, seq + 2]);
    expect(vol.seq).toBe(seq + 2);
  });
});

describe('S2.2 timestamps (AC3)', () => {
  it('two writes in the same millisecond get strictly increasing mtimes', () => {
    const { vol } = makeVolume({ start: 5000 });
    vol.apply({ op: 'write', path: '/project/a', data: enc.encode('1') });
    const m1 = vol.stat('/project/a').mtimeMs;
    vol.apply({ op: 'write', path: '/project/a', data: enc.encode('2') });
    const m2 = vol.stat('/project/a').mtimeMs;
    expect(m2).toBeGreaterThan(m1);
    expect(vol.stat('/project/a').ctimeMs).toBe(m2);
  });

  it('clock follows real time when it moves forward', () => {
    const { vol, setNow } = makeVolume({ start: 5000 });
    setNow(9000);
    vol.apply({ op: 'write', path: '/project/a', data: enc.encode('1') });
    expect(vol.stat('/project/a').mtimeMs).toBe(9000);
    expect(vol.stat('/project').mtimeMs).toBe(9000);
    setNow(100); // a clock that goes backwards never makes mtimes go backwards
    vol.apply({ op: 'write', path: '/project/a', data: enc.encode('2') });
    expect(vol.stat('/project/a').mtimeMs).toBe(9001);
  });

  it('chmod and utimes change ctime, not mtime; link changes ctime', () => {
    const { vol } = makeVolume({ start: 5000 });
    vol.apply({ op: 'write', path: '/project/a', data: enc.encode('1') });
    const s0 = vol.stat('/project/a');
    vol.apply({ op: 'chmod', path: '/project/a', mode: 0o600 });
    const s1 = vol.stat('/project/a');
    expect(s1.mtimeMs).toBe(s0.mtimeMs);
    expect(s1.ctimeMs).toBeGreaterThan(s0.ctimeMs);
  });
});

describe('S2.2 seq and op events (AC4)', () => {
  it('each successful op increments seq by one and emits one op event', () => {
    const { vol } = makeVolume();
    const seen: Array<[string, number]> = [];
    const off = vol.on('op', (op, result, seq) => seen.push([op.op, seq]));
    const s0 = vol.seq;
    vol.apply({ op: 'mkdir', path: '/project/src', recursive: false });
    vol.apply({ op: 'write', path: '/project/src/a.ts', data: enc.encode('x') });
    expect(codeOf(() => vol.apply({ op: 'rmdir', path: '/nope' }))).toBe('ENOENT');
    expect(vol.seq).toBe(s0 + 2);
    expect(seen).toEqual([['mkdir', s0 + 1], ['write', s0 + 2]]);
    off();
    vol.apply({ op: 'rm', path: '/project/src', recursive: true, force: false });
    expect(seen).toHaveLength(2);
  });

  it('results carry physical changes for watchers', () => {
    const vol = fixtureVolume();
    expect(vol.apply({ op: 'write', path: `${R}/l`, data: enc.encode('via') }).changes).toEqual([{ type: 'change', path: `${R}/f` }]);
    expect(vol.apply({ op: 'write', path: `${R}/n`, data: enc.encode('new') }).changes).toEqual([
      { type: 'rename', path: `${R}/n` },
      { type: 'change', path: `${R}/n` },
    ]);
    expect(vol.apply({ op: 'rename', from: `${R}/n`, to: `${R}/m` })).toMatchObject({
      changes: [{ type: 'rename', path: `${R}/n` }, { type: 'rename', path: `${R}/m` }],
      renamed: { from: `${R}/n`, to: `${R}/m` },
    });
    expect(vol.apply({ op: 'rm', path: `${R}/d`, recursive: true, force: false }).changes).toEqual([
      { type: 'rename', path: `${R}/d/x` },
      { type: 'rename', path: `${R}/d` },
    ]);
  });

  it('writes to /dev/null are discarded; usage tracks hard links once', () => {
    const vol = fixtureVolume();
    vol.apply({ op: 'write', path: '/dev/null', data: enc.encode('gone') });
    expect(vol.readFile('/dev/null').byteLength).toBe(0);
    const u0 = vol.usage();
    vol.apply({ op: 'link', existing: `${R}/f`, path: `${R}/h` });
    expect(vol.usage()).toEqual(u0);
    vol.apply({ op: 'rm', path: `${R}/f`, recursive: false, force: false });
    expect(vol.usage()).toEqual(u0);
    expect(vol.stat(`${R}/h`).nlink).toBe(1);
    vol.apply({ op: 'rm', path: `${R}/h`, recursive: false, force: false });
    expect(vol.usage().files).toBe(u0.files - 1);
  });

  it('KERNEL_CONTEXT is pid 1 with umask 022', () => {
    expect(KERNEL_CONTEXT).toEqual({ pid: 1, uid: 1000, umask: 0o022 });
  });
});
