import { afterEach, describe, expect, it } from 'vitest';
import { EventLoopTracker, Timeout } from '../../../src/engine/event-loop';
import { NodeCliError, parseNodeArgs, splitNodeOptions } from '../../../src/engine/node-cli';
import { runNode } from '../../../src/engine/node-runtime';
import { SOURCE_LOCATION, displayPath, formatUncaught, installStackShims, nodeStyleStack, parseStackFrames } from '../../../src/engine/stack-traces';
import { TransformCache, type TransformStore } from '../../../src/engine/transform-cache';
import { compileSource } from '../../../src/engine/source-pipeline';
import { NODE_VERSION } from '../../../src/shared/constants';
import { StdioBatcher, WorkerExitSignal, WorkerProcessPlaceholder } from '../../../src/threading/worker-stdio';
import { volumeWith } from './engine-helpers';

const native = { setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms), clearTimeout: (id: unknown) => clearTimeout(id as NodeJS.Timeout) };

class MemoryStore implements TransformStore {
  readonly map = new Map<string, string>();
  async getMany(keys: readonly string[]) {
    return keys.map((k) => this.map.get(k));
  }
  async put(key: string, value: string) {
    this.map.set(key, value);
  }
}

describe('S5.5 TransformCache', () => {
  it('AC1: a second run (new cache over the same store) performs zero transforms', async () => {
    const store = new MemoryStore();
    const run = async () => {
      const cache = new TransformCache({ store });
      await cache.prefetch('/project/main.ts');
      compileSource('/project/main.ts', 'const a: number = 1;\nexport { a };', 10, 'esm', { cache });
      compileSource('/project/dep.js', 'module.exports = 1;', 10, 'cjs', { cache });
      await cache.saveManifest('/project/main.ts');
      return cache.stats;
    };
    expect((await run()).transforms).toBe(2);
    const second = await run();
    expect(second.transforms).toBe(0);
    expect(second.prefetched).toBe(2);
    expect(second.hits).toBe(2);
  });

  it('AC2: changing content or mtime invalidates only that entry; AC3: version bump invalidates all', () => {
    const cache = new TransformCache();
    const k1 = cache.key('/a.js', 1, 'x', 'cjs');
    expect(cache.key('/a.js', 1, 'x', 'cjs')).toBe(k1);
    expect(cache.key('/a.js', 2, 'x', 'cjs')).not.toBe(k1);
    expect(cache.key('/a.js', 1, 'y', 'cjs')).not.toBe(k1);
    expect(cache.key('/b.js', 1, 'x', 'cjs')).not.toBe(k1);
    expect(new TransformCache({ version: 999 }).key('/a.js', 1, 'x', 'cjs')).not.toBe(k1);
    cache.set(k1, 'one');
    expect(cache.get(k1)).toBe('one');
    expect(cache.get('missing')).toBeUndefined();
    const small = new TransformCache({ maxEntries: 2 });
    small.set('a', '1');
    small.set('b', '2');
    small.set('c', '3');
    expect(small.get('a')).toBeUndefined();
    expect(small.get('c')).toBe('3');
  });
});

describe('S5.6 EventLoopTracker', () => {
  it('timers ref the loop; unref/clear release; idle fires once nothing is ref\'d', async () => {
    let idle = 0;
    const errors: unknown[] = [];
    const t = new EventLoopTracker({ timers: native, onIdle: () => idle++, onUncaught: (e) => errors.push(e) });
    const fired: string[] = [];
    const a = t.setTimeout(() => fired.push('a'), 5);
    expect(a).toBeInstanceOf(Timeout);
    expect(t.refCount).toBe(1);
    const b = t.setTimeout(() => fired.push('b'), 5).unref();
    expect(b.hasRef()).toBe(false);
    expect(t.refCount).toBe(1);
    const c = t.setInterval(() => fired.push('c'), 1);
    t.clearTimer(c);
    t.clearTimer(Number(t.setTimeout(() => fired.push('d'), 1)));
    t.setImmediate(() => {
      throw new Error('in immediate');
    });
    t.clearImmediate(t.setImmediate(() => fired.push('e')));
    for (let i = 0; i < 100 && idle === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(fired.sort()).toEqual(['a', 'b']);
    expect((errors[0] as Error).message).toBe('in immediate');
    expect(idle).toBeGreaterThanOrEqual(1);
    const h = t.handle();
    expect(t.refCount).toBe(1);
    h.unref().ref().close();
    expect(t.refCount).toBe(0);
    await t.track(Promise.resolve(1));
    expect(() => t.setTimeout(undefined as unknown as () => void)).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }));
    t.stop();
  });

  it('refresh() restarts a fired timer', async () => {
    const t = new EventLoopTracker({ timers: native, onIdle: () => {}, onUncaught: () => {} });
    let n = 0;
    const timer = t.setTimeout(() => n++, 2);
    await new Promise((r) => setTimeout(r, 15));
    timer.refresh();
    expect(timer.hasRef()).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(n).toBe(2);
    t.stop();
  });
});

describe('P5.T7 node CLI parsing', () => {
  it('parses -e/-p/--input-type/--import/-r/--conditions/--preserve-symlinks and execArgv', () => {
    expect(parseNodeArgs(['-e', 'x', 'a', 'b'])).toMatchObject({ mode: 'eval', code: 'x', args: ['a', 'b'], execArgv: ['-e', 'x'] });
    expect(parseNodeArgs(['--print=1+1'])).toMatchObject({ mode: 'print', code: '1+1' });
    expect(parseNodeArgs(['--input-type=module', '-e', 'x']).inputType).toBe('module');
    const inv = parseNodeArgs(['-r', './a', '--import', './b.mjs', '-C', 'development', '--preserve-symlinks', '--no-warnings', 'main.ts', '--flag']);
    expect(inv).toMatchObject({ mode: 'script', script: 'main.ts', args: ['--flag'], requires: ['./a'], imports: ['./b.mjs'], conditions: ['development'], preserveSymlinks: true });
    expect(inv.execArgv).toEqual(['-r', './a', '--import', './b.mjs', '-C', 'development', '--preserve-symlinks', '--no-warnings']);
    expect(parseNodeArgs(['--', '-weird.js']).script).toBe('-weird.js');
    expect(parseNodeArgs(['-']).mode).toBe('stdin');
    expect(parseNodeArgs([]).mode).toBe('repl');
    expect(parseNodeArgs(['-v']).mode).toBe('version');
    expect(parseNodeArgs(['--help']).mode).toBe('help');
    expect(parseNodeArgs(['x.js'], '--require ./pre --conditions "a b"')).toMatchObject({ requires: ['./pre'], conditions: ['a b'], execArgv: [] });
    expect(splitNodeOptions('-r "x y" --a')).toEqual(['-r', 'x y', '--a']);
    expect(() => parseNodeArgs(['--bogus'])).toThrow(NodeCliError);
    expect(() => parseNodeArgs(['-e'])).toThrow('-e requires an argument');
    expect(() => parseNodeArgs(['--input-type=x', '-e', '1'])).toThrow(NodeCliError);
    expect(() => parseNodeArgs(['--input-type=module', 'a.js'])).toThrow(NodeCliError);
  });
});

describe('S5.6 / FR-5.8 Node-style stack traces', () => {
  it('parses V8 and Gecko frames; formats uncaught errors with a code frame and footer', () => {
    expect(parseStackFrames('Error: x\n    at f (/p/a.js:3:9)\n    at /p/b.js:1:2')).toEqual([
      { fn: 'f', file: '/p/a.js', line: 3, column: 9 },
      { fn: '', file: '/p/b.js', line: 1, column: 2 },
    ]);
    expect(parseStackFrames('f@file:///p/a.mjs:3:9\n@/p/b.js:1:2')[0]).toEqual({ fn: 'f', file: 'file:///p/a.mjs', line: 3, column: 9 });
    expect(displayPath('file:///p/a%20b.mjs')).toBe('/p/a b.mjs');

    const err = new Error('boom');
    err.stack = 'Error: boom\n    at Object.<anonymous> (/p/a.js:2:9)';
    (err as Error & { code: string }).code = 'E_X';
    const text = formatUncaught(err, false, { lookup: () => 'line1\n  throw new Error("boom");\n', isGuestFile: () => true });
    expect(text).toBe(`/p/a.js:2\n  throw new Error("boom");\n  ^\n\nError: boom\n    at Object.<anonymous> (/p/a.js:2:9) {\n  code: 'E_X'\n}\n\nNode.js ${NODE_VERSION}\n`);

    const syntax = new SyntaxError("Unexpected token ';'");
    syntax.stack = "SyntaxError: Unexpected token ';'";
    Object.defineProperty(syntax, SOURCE_LOCATION, { value: { file: '/p/s.js', line: 1, column: 8 } });
    expect(formatUncaught(syntax, false, { lookup: () => 'let x = ;', isGuestFile: () => true })).toContain("/p/s.js:1\nlet x = ;\n        ^\n\nSyntaxError: Unexpected token ';'");

    expect(formatUncaught('str', false, { lookup: () => undefined, isGuestFile: () => true })).toContain("Uncaught 'str'");
    expect(formatUncaught(42, true, { lookup: () => undefined, isGuestFile: () => true })).toContain('The promise rejected with the reason "42".');

    const gecko = new Error('g');
    gecko.stack = 'f@/p/a.js:1:5\n@https://host.localtest.me:5443/__worker__.js:9:9';
    expect(nodeStyleStack(gecko)).toBe('Error: g\n    at f (/p/a.js:1:5)');
  });

  it('installs captureStackTrace where missing', () => {
    const Fake = function FakeError() {} as unknown as ErrorConstructor;
    (Fake as unknown as { prototype: Error }).prototype = Object.create(Error.prototype);
    installStackShims(Object.assign(function () {
      return new Error();
    }, {}) as unknown as ErrorConstructor);
    const E = Error as ErrorConstructor & { captureStackTrace: (o: object) => void };
    const o: { stack?: string } = {};
    E.captureStackTrace(o);
    expect(typeof o.stack).toBe('string');
  });
});

describe('S5.6 runNode exit semantics (fake worker host)', () => {
  const live: Array<() => void> = [];
  afterEach(() => {
    while (live.length) live.pop()!();
  });

  async function node(files: Record<string, string>, args: string[], opts: { persistent?: boolean } = {}) {
    const posted: Array<{ type: string; data?: Uint8Array }> = [];
    const batcher = new StdioBatcher((m) => posted.push(m as { type: string; data?: Uint8Array }));
    batcher.setPid(100);
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((r) => (resolveExit = r));
    let finished = false;
    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      batcher.flushAll();
      resolveExit(code);
    };
    const proc = new WorkerProcessPlaceholder(batcher, (code) => {
      finish(code);
      throw new WorkerExitSignal(code);
    });
    proc.configure({ pid: 100, ppid: 1, cwd: '/project', env: { HOME: '/home/user' }, argv: [] });
    const scope: Record<string, unknown> = {};
    scope.console = { log: (...a: unknown[]) => batcher.write('stdout', `${a.join(' ')}\n`) };
    const t0 = Date.now();
    void runNode(
      {
        scope,
        proc,
        fs: volumeWith(files),
        stdout: (s) => batcher.write('stdout', s),
        stderr: (s) => batcher.write('stderr', s),
        finish,
        isExitSignal: (e) => e instanceof WorkerExitSignal,
        nativeTimers: native,
        persistent: opts.persistent,
      },
      args,
    );
    live.push(() => finish(-1));
    const code = await Promise.race([exited, new Promise<number>((r) => setTimeout(() => r(-2), 2000))]);
    const text = (kind: string) => posted.filter((m) => m.type === kind).map((m) => new TextDecoder().decode(m.data)).join('');
    return { code, ms: Date.now() - t0, stdout: text('stdout'), stderr: text('stderr'), proc };
  }

  it('AC1: a pending setTimeout keeps the process alive, then exit 0', async () => {
    const r = await node({ '/project/t.js': "const { setTimeout } = require('timers');\nsetTimeout(() => require('process').stdout.write('done\\n'), 100);" }, ['t.js']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('done\n');
    expect(r.ms).toBeGreaterThanOrEqual(90);
  });

  it('AC2: a ref\'d handle keeps the process alive; unref() lets it exit', async () => {
    const r = await node({ '/project/t.js': "const { setInterval } = require('timers');\nsetInterval(() => {}, 1000).unref();" }, ['t.js']);
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(500);
  });

  it('AC3: beforeExit can schedule more work; process.exit(3) skips beforeExit; exitCode is honoured', async () => {
    const r = await node(
      {
        '/project/t.js':
          "const process = require('process'); const { setTimeout } = require('timers');\nlet n = 0;\nprocess.on('beforeExit', (c) => { process.stdout.write(`beforeExit ${c} ${n}\\n`); if (n++ < 1) setTimeout(() => {}, 10); });\nprocess.on('exit', (c) => process.stdout.write(`exit ${c}\\n`));\nprocess.exitCode = 4;",
      },
      ['t.js'],
    );
    expect(r.stdout).toBe('beforeExit 4 0\nbeforeExit 4 1\nexit 4\n');
    expect(r.code).toBe(4);
    const e = await node({ '/project/e.js': "const process = require('process');\nprocess.on('beforeExit', () => process.stdout.write('never'));\nprocess.exit(3);" }, ['e.js']);
    expect(e.code).toBe(3);
    expect(e.stdout).toBe('');
  });

  it('AC4: an uncaught exception prints Node-style output and exits 1; uncaughtException handlers keep it alive', async () => {
    const r = await node({ '/project/src/boom.js': '\nfunction f() {\n  throw new Error("boom");\n}\nf();\n' }, ['src/boom.js']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^\/project\/src\/boom\.js:3\n {2}throw new Error\("boom"\);\n {2}\^\n\nError: boom\n {4}at f \(\/project\/src\/boom\.js:3:9\)/);
    expect(r.stderr.endsWith(`\nNode.js ${NODE_VERSION}\n`)).toBe(true);
    const h = await node(
      { '/project/h.js': "const p = require('process'); const { setTimeout } = require('timers');\np.on('uncaughtException', (e, origin) => p.stdout.write(`caught ${e.message} ${origin}\\n`));\nsetTimeout(() => { throw new Error('late'); }, 1);" },
      ['h.js'],
    );
    expect(h.stdout).toBe('caught late uncaughtException\n');
    expect(h.code).toBe(0);
  });

  it('-e / -p / --input-type=module, argv, version, help, bad options, persistent', async () => {
    // `-e` globals (require, module, …) need the real worker global; covered in node-cli.browser.test.ts.
    expect((await node({}, ['-p', '6 * 7'])).stdout).toBe('42\n');
    expect((await node({ '/project/m.mjs': 'export const v = 5;' }, ['--input-type=module', '-e', "import { v } from './m.mjs'; import p from 'node:process'; p.stdout.write(String(v));"])).stdout).toBe('5');
    expect((await node({}, ['-v'])).stdout).toBe(`${NODE_VERSION}\n`);
    expect((await node({}, ['--help'])).stdout).toContain('Usage: node');
    const bad = await node({}, ['--nope']);
    expect([bad.code, bad.stderr]).toEqual([9, '/usr/local/bin/node: bad option: --nope\n']);
    const missing = await node({}, ['nope.js']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Cannot find module '/project/nope.js'");
    const tla = await node({ '/project/hang.mjs': 'await new Promise(() => {});' }, ['hang.mjs']);
    expect(tla.code).toBe(13);
    expect(tla.stderr).toContain('Warning: Detected unsettled top-level await at file:///project/hang.mjs');
    const repl = await node({}, []);
    expect(repl.code).toBe(-2); // non-TTY stdin: waits for the script on stdin
    const persistent = await node({ '/project/p.js': '1;' }, ['p.js'], { persistent: true });
    expect(persistent.code).toBe(-2);
    const req = await node({ '/project/pre.js': "require('process').stdout.write('pre ');", '/project/m.js': "require('process').stdout.write('main');" }, ['-r', './pre.js', 'm.js']);
    expect(req.stdout).toBe('pre main');
  });
});
