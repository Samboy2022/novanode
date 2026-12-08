import { describe, expect, it } from 'vitest';
import { WatchRegistry, type WatchEvent } from '../../../src/vfs/watchers';
import { codeOf, makeVolume } from './helpers';

const enc = new TextEncoder();
const tick = () => new Promise<void>((r) => queueMicrotask(r));

function setup() {
  const { vol, logger } = makeVolume();
  vol.applyBatch([
    { op: 'mkdir', path: '/project/src/a', recursive: true },
    { op: 'write', path: '/project/src/a/b.ts', data: enc.encode('v1') },
  ]);
  const reg = new WatchRegistry(vol, { logger });
  return { vol, reg };
}

describe('S2.3 watchers', () => {
  it('AC1: a recursive watch gets one change event within 5 ms of a write', async () => {
    const { vol, reg } = setup();
    const events: Array<WatchEvent & { at: number }> = [];
    reg.watch('/project/src', { recursive: true }, (e) => events.push({ ...e, at: performance.now() }));
    const t0 = performance.now();
    const { seq } = vol.apply({ op: 'write', path: '/project/src/a/b.ts', data: enc.encode('v2') });
    await tick();
    expect(events).toEqual([{ type: 'change', path: '/project/src/a/b.ts', seq, at: expect.any(Number) }]);
    expect(events[0]!.at - t0).toBeLessThan(5);
  });

  it('AC1: a non-recursive dir watch sees direct children only; a file watch sees the file', async () => {
    const { vol, reg } = setup();
    const dir: string[] = [];
    const file: string[] = [];
    reg.watch('/project/src', {}, (e) => dir.push(e.path));
    reg.watch('/project/src/a/b.ts', {}, (e) => file.push(e.path));
    vol.apply({ op: 'write', path: '/project/src/a/b.ts', data: enc.encode('v2') });
    vol.apply({ op: 'write', path: '/project/src/top.ts', data: enc.encode('x') });
    await tick();
    expect(dir).toEqual(['/project/src/top.ts', '/project/src/top.ts']);
    expect(file).toEqual(['/project/src/a/b.ts']);
  });

  it('AC2: create and delete emit rename; rename(a, b) emits rename for both', async () => {
    const { vol, reg } = setup();
    const events: Array<[string, string]> = [];
    reg.watch('/project', { recursive: true }, (e) => events.push([e.type, e.path]));
    vol.apply({ op: 'write', path: '/project/new.ts', data: new Uint8Array(0) });
    vol.apply({ op: 'rename', from: '/project/new.ts', to: '/project/moved.ts' });
    vol.apply({ op: 'rm', path: '/project/moved.ts', recursive: false, force: false });
    await tick();
    // new.ts: created then renamed away (coalesced to one rename); moved.ts: created by rename, then deleted.
    expect(events).toEqual([
      ['rename', '/project/new.ts'],
      ['rename', '/project/moved.ts'],
    ]);
  });

  it('AC3: events for the same path in one tick are coalesced; the next tick delivers again', async () => {
    const { vol, reg } = setup();
    const events: WatchEvent[] = [];
    reg.watch('/project/src', { recursive: true }, (e) => events.push(e));
    vol.apply({ op: 'write', path: '/project/src/a/b.ts', data: enc.encode('1') });
    vol.apply({ op: 'write', path: '/project/src/a/b.ts', data: enc.encode('2') });
    const last = vol.apply({ op: 'write', path: '/project/src/a/b.ts', data: enc.encode('3') });
    await tick();
    expect(events).toEqual([{ type: 'change', path: '/project/src/a/b.ts', seq: last.seq }]);
    vol.apply({ op: 'write', path: '/project/src/a/b.ts', data: enc.encode('4') });
    await tick();
    expect(events).toHaveLength(2);
  });

  it('AC4: close() stops delivery immediately, even for queued events', async () => {
    const { vol, reg } = setup();
    const events: WatchEvent[] = [];
    const h = reg.watch('/project/src', { recursive: true }, (e) => events.push(e));
    vol.apply({ op: 'write', path: '/project/src/a/b.ts', data: enc.encode('x') });
    h.close();
    await tick();
    expect(events).toEqual([]);
    expect(reg.size).toBe(0);
    h.close(); // idempotent
  });

  it('a listener closing another watcher mid-flush stops the other one', async () => {
    const { vol, reg } = setup();
    const seen: string[] = [];
    const other: { handle?: { close(): void } } = {};
    reg.watch('/project/src', { recursive: true }, () => {
      seen.push('a');
      other.handle?.close();
    });
    other.handle = reg.watch('/project/src', { recursive: true }, () => seen.push('b'));
    vol.apply({ op: 'write', path: '/project/src/a/b.ts', data: enc.encode('x') });
    await tick();
    expect(seen).toEqual(['a']);
  });

  it('watches the physical path: events via a symlinked dir reach the real dir watcher', async () => {
    const { vol, reg } = setup();
    vol.apply({ op: 'symlink', target: '/project/src', path: '/project/link' });
    const events: string[] = [];
    const h = reg.watch('/project/link', { recursive: true }, (e) => events.push(e.path));
    expect(h.path).toBe('/project/src');
    vol.apply({ op: 'write', path: '/project/link/a/b.ts', data: enc.encode('x') });
    await tick();
    expect(events).toEqual(['/project/src/a/b.ts']);
  });

  it('recursive watch on / sees everything; missing paths throw ENOENT (syscall watch)', async () => {
    const { vol, reg } = setup();
    const events: string[] = [];
    reg.watch('/', { recursive: true }, (e) => events.push(e.path));
    vol.apply({ op: 'write', path: '/tmp/x', data: enc.encode('x') });
    await tick();
    expect(events).toContain('/tmp/x');
    expect(() => reg.watch('/nope', {}, () => undefined)).toThrow("ENOENT: no such file or directory, watch '/nope'");
    expect(codeOf(() => reg.watch('/project/src/a/b.ts/x', {}, () => undefined))).toBe('ENOTDIR');
  });

  it('a throwing listener does not stop others; dispose closes all', async () => {
    const { vol, reg } = setup();
    const seen: string[] = [];
    reg.watch('/project', { recursive: true }, () => {
      throw new Error('boom');
    });
    reg.watch('/project', { recursive: true, persistent: false }, () => seen.push('ok'));
    vol.apply({ op: 'write', path: '/project/f', data: enc.encode('x') });
    await tick();
    expect(seen.length).toBeGreaterThan(0);
    reg.dispose();
    expect(reg.size).toBe(0);
    vol.apply({ op: 'write', path: '/project/f', data: enc.encode('y') });
    await tick();
    expect(seen.length).toBe(2);
  });
});
