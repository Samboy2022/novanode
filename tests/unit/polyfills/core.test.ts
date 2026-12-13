/**
 * S6.1 AC1–AC5: `process`, `buffer`, `events`, `timers`, `util`, `console` (10 §2, §3, §8).
 *
 * The polyfills are exercised in Node here (no worker), which is exactly how the unit tier is meant
 * to run (15 §1): the same objects the bundle ships, without a browser. Browser-specific behaviour
 * (real `SharedArrayBuffer`, stdio frames) is covered by the browser suite.
 */
import { describe, expect, it, vi } from 'vitest';
import { createBufferBuiltin } from '../../../src/polyfills/node/buffer';
import { createEventsBuiltin } from '../../../src/polyfills/node/events';
import { createProcessBuiltin } from '../../../src/polyfills/node/process';
import { createTimersBuiltin } from '../../../src/polyfills/node/timers';
import { createUtilBuiltin, deepEqual } from '../../../src/polyfills/node/util';
import { createConsoleBuiltin } from '../../../src/polyfills/node/console';
import { installNodeGlobals } from '../../../src/polyfills/node/globals';
import { registerNodePolyfills } from '../../../src/polyfills';
import { BuiltinRegistry } from '../../../src/engine/builtins';

/** A minimal live process like `WorkerProcessPlaceholder`, with captured stdio. */
function fakeProcess(): {
  proc: Record<string, unknown>;
  out: string[];
  err: string[];
  listeners: Map<string, Array<(...a: unknown[]) => void>>;
} {
  const out: string[] = [];
  const err: string[] = [];
  const listeners = new Map<string, Array<(...a: unknown[]) => void>>();
  const emit = (event: string, ...args: unknown[]): boolean => {
    const list = listeners.get(event);
    if (!list || list.length === 0) return false;
    for (const fn of [...list]) fn(...args);
    return true;
  };
  const proc = {
    pid: 101,
    ppid: 1,
    argv: ['/usr/local/bin/node', '/project/x.js'],
    env: { HOME: '/home/user', PATH: '/usr/bin' },
    exitCode: undefined as number | undefined,
    cwd: () => '/project',
    exit: (code?: number): never => {
      throw new Error(`exit:${code}`);
    },
    emit,
    on: (event: string, fn: (...a: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return proc;
    },
    once: (event: string, fn: (...a: unknown[]) => void) => proc.on(event, fn),
    listenerCount: (event: string) => listeners.get(event)?.length ?? 0,
    stdout: {
      isTTY: false,
      columns: 80,
      rows: 24,
      write: (chunk: unknown) => {
        out.push(String(chunk));
        return true;
      },
    },
    stderr: {
      isTTY: false,
      columns: 80,
      rows: 24,
      write: (chunk: unknown) => {
        err.push(String(chunk));
        return true;
      },
    },
    stdin: { isTTY: false },
  };
  return { proc, out, err, listeners };
}

function hostFor(scope: Record<string, unknown> = {}): {
  host: Parameters<typeof registerNodePolyfills>[1];
  out: string[];
  err: string[];
  proc: Record<string, unknown>;
} {
  const { proc, out, err } = fakeProcess();
  const registry = new BuiltinRegistry();
  const host = {
    process: proc as never,
    cwd: () => '/project',
    scope,
    registry,
  };
  return { host, out, err, proc };
}

describe('S6.1 process, buffer, events, timers, util, console', () => {
  it('AC1: process reports Node 22 identity, argv, env coercion and a real nextTick order', async () => {
    const { host, proc } = hostFor();
    const p = createProcessBuiltin(host) as Record<string, unknown>;

    expect(p).toBe(proc);
    expect(p.version).toBe('v22.12.0');
    expect((p.versions as Record<string, string>).node).toBe('22.12.0');
    expect((p.versions as Record<string, string>).novanode).toBe('0.1.0');
    expect(p.platform).toBe('linux');
    expect(p.arch).toBe('x64');
    expect(p.argv0).toBe('node');
    expect(p.execPath).toBe('/usr/local/bin/node');
    expect((p.release as { name: string }).name).toBe('node');

    // env coerces writes to strings and reads missing keys as undefined (10 §3).
    const env = p.env as Record<string, string>;
    env.NUM = 42 as unknown as string;
    expect(env.NUM).toBe('42');
    expect(env.MISSING).toBeUndefined();
    expect('HOME' in env).toBe(true);

    // nextTick runs before promise microtasks.
    const order: string[] = [];
    (p.nextTick as (fn: () => void) => void)(() => order.push('tick'));
    await Promise.resolve().then(() => order.push('promise'));
    expect(order).toEqual(['tick', 'promise']);

    // hrtime is monotonic and bigint variant exists.
    const [s, ns] = (p.hrtime as () => [number, number])();
    expect(s).toBeGreaterThanOrEqual(0);
    expect(ns).toBeLessThan(1e9);
    expect(typeof (p.hrtime as { bigint: () => bigint }).bigint()).toBe('bigint');

    expect(typeof (p.memoryUsage as () => Record<string, number>)().heapUsed).toBe('number');
    expect(p.getuid).toBeTypeOf('function');
    expect((p.getuid as () => number)()).toBe(1000);
  });

  it('AC2: process.binding and process.dlopen are loud, not silent', () => {
    const { host } = hostFor();
    const p = createProcessBuiltin(host) as Record<string, unknown>;
    expect(() => (p.binding as (n: string) => void)('fs')).toThrow(/not supported in the browser/);
    expect((() => {
      try {
        (p.dlopen as () => void)();
        return '';
      } catch (e) {
        return (e as { code: string }).code;
      }
    })()).toBe('ERR_NOT_SUPPORTED_IN_BROWSER');
  });

  it('AC3: buffer encodes/decodes like Node and rejects unsupported transcodes loudly', () => {
    const { Buffer } = createBufferBuiltin();
    const fromString = Buffer.from('héllo');
    expect(fromString.toString('utf8')).toBe('héllo');
    expect(fromString.toString('base64')).toBe('aMOpbGxv');
    expect(Buffer.from('aMOpbGxv', 'base64').toString()).toBe('héllo');
    expect(Buffer.byteLength('héllo')).toBe(6);
    expect(Buffer.from([1, 2, 3])).toHaveLength(3);
    expect(Buffer.isBuffer(fromString)).toBe(true);
    expect(fromString).toBeInstanceOf(Uint8Array);

    expect(() => Buffer.alloc(4)).not.toThrow();
    const builtin = createBufferBuiltin();
    expect((builtin.constants as { MAX_LENGTH: number }).MAX_LENGTH).toBe(4_294_967_296);
    // transcode supports utf8/latin1/ascii/utf16le and refuses the rest rather than guessing.
    expect(() => (builtin.transcode as (b: Uint8Array, f: string, t: string) => Uint8Array)(Buffer.from('hi'), 'base64', 'utf8')).toThrow(
      /transcode/,
    );
    expect((builtin.isUtf8 as (b: Uint8Array) => boolean)(Buffer.from('héllo'))).toBe(true);
    expect((builtin.isAscii as (b: Uint8Array) => boolean)(Buffer.from('abc'))).toBe(true);
    expect((builtin.isAscii as (b: Uint8Array) => boolean)(Buffer.from('héllo'))).toBe(false);
  });

  it('AC4: events match Node — ordering, once, removeListener, error, statics', () => {
    const events = createEventsBuiltin();
    const Emitter = events.EventEmitter as new () => {
      on(e: string, f: (...a: unknown[]) => void): unknown;
      once(e: string, f: (...a: unknown[]) => void): unknown;
      off(e: string, f: (...a: unknown[]) => void): unknown;
      emit(e: string, ...a: unknown[]): boolean;
      listenerCount(e: string): number;
    };
    const e = new Emitter();
    const calls: string[] = [];
    const a = (v: unknown) => calls.push(`a:${String(v)}`);
    const b = (v: unknown) => calls.push(`b:${String(v)}`);
    e.on('x', a);
    e.on('x', b);
    e.emit('x', 1);
    expect(calls).toEqual(['a:1', 'b:1']);

    e.off('x', a);
    e.emit('x', 2);
    expect(calls).toEqual(['a:1', 'b:1', 'b:2']);

    // once fires exactly once.
    const onceCalls: number[] = [];
    e.once('y', (v) => onceCalls.push(v as number));
    e.emit('y', 1);
    e.emit('y', 2);
    expect(onceCalls).toEqual([1]);
    expect(e.listenerCount('y')).toBe(0);

    // Emitting 'error' with no listener throws like Node.
    expect(() => e.emit('error', new Error('boom'))).toThrow('boom');

    // Statics exist for `import { once } from 'node:events'`.
    expect(typeof events.once).toBe('function');
    expect(typeof events.on).toBe('function');
    expect(events.defaultMaxListeners).toBe(10);
    expect(typeof events.captureRejectionSymbol).toBe('symbol');
  });

  it('AC5: util implementsthe documented helpers and util.types answers from the value', async () => {
    const { host } = hostFor();
    const util = createUtilBuiltin(host) as Record<string, unknown>;

    // inspect matches Node's own output (vendored Node implementation).
    expect(util.inspect as (v: unknown) => string).toBeTypeOf('function');
    expect((util.inspect as (v: unknown) => string)({ a: 1 })).toBe('{ a: 1 }');
    expect((util.format as (f: string, ...a: unknown[]) => string)('%s=%d', 'a', 1)).toBe('a=1');

    // promisify: node-style callback → promise, with the multi-value rule.
    const fn = (a: number, b: number, cb: (err: Error | null, v: number, w: number) => void) => cb(null, a, b);
    const promisified = (util.promisify as (f: unknown) => (...a: unknown[]) => Promise<unknown>)(fn);
    expect(await promisified(1, 2)).toEqual([1, 2]);

    const single = (a: number, cb: (err: Error | null, v: number) => void) => cb(null, a * 2);
    const singleP = (util.promisify as (f: unknown) => (...a: unknown[]) => Promise<unknown>)(single);
    expect(await singleP(3)).toBe(6);

    // callbackify back to a callback.
    let seen: unknown;
    const cbFn = (util.callbackify as (f: unknown) => (...a: unknown[]) => void)(async (v: number) => v + 1);
    await new Promise<void>((resolve) => {
      cbFn(1, (err: unknown, value: unknown) => {
        seen = err ?? value;
        resolve();
      });
    });
    expect(seen).toBe(2);

    const types = util.types as Record<string, (v: unknown) => boolean>;
    expect(types.isDate!(new Date())).toBe(true);
    expect(types.isPromise!(Promise.resolve())).toBe(true);
    expect(types.isMap!(new Map())).toBe(true);
    expect(types.isTypedArray!(new Uint8Array(1))).toBe(true);
    expect(types.isProxy!({})).toBe(false);
    expect(types.isNativeError!(new TypeError('x'))).toBe(true);

    expect(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(deepEqual({ a: 1 }, { a: 2 })).toBe(false);
    expect(deepEqual(NaN, NaN)).toBe(true);

    // parseArgs with defaults, short flags and multiple values.
    const parsed = (util.parseArgs as (c: unknown) => { values: Record<string, unknown>; positionals: string[] })({
      args: ['--name', 'x', '-v', '--tag', 'a', '--tag', 'b', 'pos'],
      options: { name: { type: 'string' }, verbose: { type: 'boolean', short: 'v' }, tag: { type: 'string', multiple: true } },
      allowPositionals: true,
    });
    expect(parsed.values).toEqual({ name: 'x', verbose: true, tag: ['a', 'b'] });
    expect(parsed.positionals).toEqual(['pos']);

    // getSystemErrorName takes libuv's negative errno.
    expect((util.getSystemErrorName as (n: number) => string)(-2)).toBe('ENOENT');
    expect((util.stripVTControlCharacters as (s: string) => string)('\u001b[31mred\u001b[39m')).toBe('red');
  });

  it('AC6: timers delegate to the tracker-installed globals so unref() still works', () => {
    const setTimeout = vi.fn((fn: (...a: unknown[]) => void) => {
      fn();
      return { unref: () => undefined, hasRef: () => false };
    });
    const { host } = hostFor({ setTimeout });
    const timers = createTimersBuiltin(host);
    const fired: string[] = [];
    const handle = timers.setTimeout(() => fired.push('ran'), 1) as { hasRef: () => boolean };
    expect(fired).toEqual(['ran']);
    expect(setTimeout).toHaveBeenCalled();
    expect(handle.hasRef()).toBe(false);
  });

  it('AC7: console writes through process stdout/stderr with Node formatting and state', () => {
    const { host, out, err } = hostFor();
    const consoleBuiltin = createConsoleBuiltin(host);
    consoleBuiltin.log('a', 1, { b: 2 });
    expect(out[0]).toBe("a 1 { b: 2 }\n");
    consoleBuiltin.error('bad');
    expect(err[0]).toBe('bad\n');

    consoleBuiltin.count();
    consoleBuiltin.count();
    expect(out.some((l) => l.includes('default: 1'))).toBe(true);
    expect(out.some((l) => l.includes('default: 2'))).toBe(true);

    consoleBuiltin.group('g');
    consoleBuiltin.log('indented');
    expect(out.some((l) => l === '  indented\n')).toBe(true);
    consoleBuiltin.groupEnd();
    consoleBuiltin.log('flat');
    expect(out.some((l) => l === 'flat\n')).toBe(true);

    consoleBuiltin.table([{ a: 1, b: 2 }]);
    expect(out.at(-1)).toContain('(index)');
  });

  it('AC8: the registry resolves node: and bare names to one instance and is loud for gaps', () => {
    const { host } = hostFor();
    const registry = registerNodePolyfills(new BuiltinRegistry(), host);
    expect(registry.load('node:buffer')).toBe(registry.load('buffer'));
    expect(registry.load('node:events')).toBe(registry.load('events'));
    expect(registry.load('node:util')).toBe(registry.load('util'));
    expect(registry.load('node:path')).toBe(registry.load('path'));

    // A builtin with no implementation at all → the registry's loud, named error.
    // (`node:http` was the example here until Phase 7 implemented it; `node:sqlite` has no polyfill.)
    expect(() => registry.load('node:sqlite')).toThrow(expect.objectContaining({ code: 'ERR_NOT_SUPPORTED' }));
    // A deliberately unsupported builtin exists but throws on call (S6.6).
    const cluster = registry.load('node:cluster') as { fork: () => void };
    expect(typeof cluster.fork).toBe('function');
    expect(() => cluster.fork()).toThrow(/not supported in the browser/);
  });

  it('AC9: Node 22 globals are installed and browser-only ones are hidden (10 §8)', () => {
    const scope: Record<string, unknown> = {
      window: {},
      document: {},
      location: { href: 'https://x' },
      localStorage: {},
      structuredClone: (v: unknown) => v,
      queueMicrotask: (fn: () => void) => fn(),
    };
    const { host } = hostFor(scope);
    installNodeGlobals(scope);
    registerNodePolyfills(new BuiltinRegistry(), host);

    expect(scope.global).toBe(scope);
    // A leaked `window` makes packages take the browser branch; it must be gone.
    expect(scope.window).toBeUndefined();
    expect(scope.document).toBeUndefined();
    expect(scope.location).toBeUndefined();
    expect(scope.localStorage).toBeUndefined();

    const nav = scope.navigator as { platform: string; userAgent: string; hardwareConcurrency: number };
    expect(nav.platform).toBe('Linux x86_64');
    expect(nav.userAgent).toBe('Node.js/22');
    expect(nav.hardwareConcurrency).toBeGreaterThan(0);

    // `Buffer` and `console` are the real implementations without anyone requiring them.
    expect(typeof (scope.Buffer as { from: unknown }).from).toBe('function');
    expect(typeof (scope.console as { table: unknown }).table).toBe('function');
  });
});
