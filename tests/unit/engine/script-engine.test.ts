import { describe, expect, it } from 'vitest';
import { parseStackFrames } from '../../../src/engine/stack-traces';
import { engineWith } from './engine-helpers';

const G = globalThis as Record<string, unknown>;

describe('S5.2 CommonJS loader and module registry', () => {
  it('AC1: circular require returns the partially filled exports like Node', () => {
    const { engine } = engineWith({
      '/project/a.js': "exports.early = 'a1'; const b = require('./b'); exports.late = 'a2'; exports.bSaw = b.saw;",
      '/project/b.js': "const a = require('./a'); exports.saw = Object.keys(a).join(',');",
    });
    const a = engine.createRequire('/project/main.js')('./a') as Record<string, unknown>;
    expect(a).toEqual({ early: 'a1', late: 'a2', bSaw: 'early' });
  });

  it('AC2: require.resolve, require.resolve.paths, require.cache deletion and module.children', () => {
    const { engine } = engineWith({
      '/project/lib/util.js': "module.exports = { n: Math.random() };",
      '/project/main.js':
        "const u = require('./lib/util'); module.exports = { resolved: require.resolve('./lib/util'), fs: require.resolve('fs'), " +
        "rel: require.resolve.paths('./x'), bare: require.resolve.paths('pkg'), builtin: require.resolve.paths('node:fs'), " +
        "children: module.children.map(c => c.id), u, mainIsMe: require.main === module };",
      '/project/node_modules/pkg/index.js': "module.exports = 'pkg';",
    });
    const req = engine.createRequire('/project/x.js');
    const out = req('./main') as Record<string, unknown>;
    expect(out.resolved).toBe('/project/lib/util.js');
    expect(out.fs).toBe('fs');
    expect(out.rel).toEqual(['/project']);
    expect(out.bare).toEqual(['/project/node_modules', '/node_modules', '/home/user/.node_modules', '/home/user/.node_libraries', '/usr/local/lib/node']);
    expect(out.builtin).toBeNull();
    expect(out.children).toEqual(['/project/lib/util.js']);
    expect(req.resolve('pkg', { paths: ['/project'] })).toBe('/project/node_modules/pkg/index.js');

    const first = req('./lib/util');
    expect(req('./lib/util')).toBe(first);
    expect(Object.keys(req.cache)).toContain('/project/lib/util.js');
    delete req.cache['/project/lib/util.js'];
    expect('/project/lib/util.js' in req.cache).toBe(false);
    expect(req('./lib/util')).not.toBe(first);
  });

  it('AC3: JSON files load as objects; invalid JSON names the file', () => {
    const { engine } = engineWith({ '/project/ok.json': '﻿{"a":[1,2]}', '/project/bad.json': '{"a": }' });
    const req = engine.createRequire('/project/x.js');
    expect(req('./ok.json')).toEqual({ a: [1, 2] });
    expect(() => req('./bad.json')).toThrow(/^\/project\/bad\.json: /);
    expect('/project/bad.json' in req.cache).toBe(false);
  });

  it('AC4: stacks show the real file path and line (sourceURL), Node frame names', () => {
    const { engine } = engineWith({ '/project/src/throws.js': '// line 1\n\nfunction boom() {\n  throw new Error("boom");\n}\nboom();\n' });
    let stack = '';
    try {
      engine.createRequire('/project/x.js')('./src/throws');
    } catch (err) {
      stack = (err as Error).stack!;
    }
    const frames = parseStackFrames(stack);
    expect(frames[0]).toMatchObject({ fn: 'boom', file: '/project/src/throws.js', line: 4, column: 9 });
    expect(frames[1]).toMatchObject({ fn: 'Object.<anonymous>', file: '/project/src/throws.js', line: 6 });
  });

  it('CJS: this === module.exports, sloppy by default, strict when the file says so; failed module leaves the cache', () => {
    const { engine } = engineWith({
      '/project/sloppy.js': 'module.exports = { same: this === module.exports, sloppy: (function () { return this; })() !== undefined };',
      '/project/strict.js': '"use strict";\nmodule.exports = (function () { return this; })() === undefined;',
      '/project/fails.js': 'exports.x = 1;\nthrow new Error("load failed");',
      '/project/self.js': 'const self = this; let location = 1; module.exports = [typeof window, typeof document, self === exports, location];',
    });
    const req = engine.createRequire('/project/x.js');
    expect(req('./sloppy')).toEqual({ same: true, sloppy: true });
    expect(req('./strict')).toBe(true);
    expect(() => req('./fails')).toThrow('load failed');
    expect('/project/fails.js' in req.cache).toBe(false);
    expect(req('./self')).toEqual(['undefined', 'undefined', true, 1]);
  });

  it('errors: invalid ids, missing modules, native addons, unavailable builtins', () => {
    const { engine } = engineWith({ '/project/addon.node': 'x', '/project/m.wasm': 'x' });
    const req = engine.createRequire('/project/x.js');
    expect(() => req(42 as unknown as string)).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }));
    expect(() => req('')).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }));
    expect(() => req('./nope')).toThrow(expect.objectContaining({ code: 'MODULE_NOT_FOUND' }));
    expect(() => req('./addon.node')).toThrow(expect.objectContaining({ code: 'ERR_NATIVE_ADDON' }));
    expect(() => req('./m.wasm')).toThrow(expect.objectContaining({ code: 'ERR_NOT_SUPPORTED' }));
    expect(() => req('fs')).toThrow(expect.objectContaining({ code: 'ERR_NOT_SUPPORTED' }));
    expect(() => req('node:nope')).toThrow(expect.objectContaining({ code: 'ERR_UNKNOWN_BUILTIN_MODULE' }));
  });

  it('module builtin: createRequire, builtinModules, isBuiltin, _resolveFilename', () => {
    const { engine } = engineWith({ '/project/lib/a.js': 'module.exports = "A";' });
    type Fn = (...a: unknown[]) => unknown;
    const Module = engine.createRequire('/project/x.js')('module') as {
      isBuiltin: Fn;
      createRequire: Fn;
      _resolveFilename: Fn;
      register: Fn;
      builtinModules: string[];
    };
    expect(Module.isBuiltin('node:fs')).toBe(true);
    expect(Module.isBuiltin('node:test')).toBe(true);
    expect(Module.isBuiltin('test')).toBe(false);
    expect(Module.builtinModules).toContain('fs');
    const req = Module.createRequire('file:///project/lib/') as (s: string) => unknown;
    expect(req('./a')).toBe('A');
    expect(Module._resolveFilename('./lib/a', { filename: '/project/x.js' })).toBe('/project/lib/a.js');
    expect(() => Module.createRequire('relative.js')).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }));
    // 10 §2: `module.register` cannot hook the browser loader, so it warns and returns.
    expect(Module.register()).toBeUndefined();
  });
});

describe('S5.3 ESM transform with live bindings, import.meta and TLA', () => {
  const imp = (engine: ReturnType<typeof engineWith>['engine'], spec: string) => engine.dynamicImport(spec, '/project/x.js');

  it('AC1: live bindings — an exporter changing `export let` is visible to importers', async () => {
    const { engine } = engineWith({
      '/project/counter.mjs': 'export let count = 0;\nexport function inc() { count++; }',
      '/project/main.mjs': "import { count, inc } from './counter.mjs';\nconst before = count; inc(); inc();\nexport const seen = [before, count];",
    });
    const ns = await imp(engine, './main.mjs');
    expect(ns.seen).toEqual([0, 2]);
    expect(Object.prototype.toString.call(ns)).toBe('[object Module]');
  });

  it('AC2: circular imports evaluate in spec order; hoisted functions callable, TDZ for let', async () => {
    const order: string[] = [];
    G.__nnOrder = order;
    const { engine } = engineWith({
      '/project/a.mjs': "import { b } from './b.mjs';\nglobalThis.__nnOrder.push('a');\nexport function a() { return 'a>' + b(); }\nexport let late = 1;",
      '/project/b.mjs':
        "import { a, late } from './a.mjs';\nglobalThis.__nnOrder.push('b');\nexport function b() { return 'b'; }\nlet tdz = 'none'; try { late; } catch (e) { tdz = e.name; }\nexport const info = [typeof a, tdz];",
      '/project/main.mjs': "import { a } from './a.mjs';\nimport { info } from './b.mjs';\nglobalThis.__nnOrder.push('main');\nexport const r = [a(), info];",
    });
    const ns = await imp(engine, './main.mjs');
    expect(order).toEqual(['b', 'a', 'main']);
    expect(ns.r).toEqual(['a>b', ['function', 'ReferenceError']]);
  });

  it('AC3: import.meta.url / dirname / filename / resolve()', async () => {
    const { engine } = engineWith({
      '/project/src/meta.mjs': "export const m = [import.meta.url, import.meta.dirname, import.meta.filename, import.meta.resolve('./other.mjs'), import.meta.resolve('node:fs')];",
      '/project/src/other.mjs': '',
    });
    const ns = await imp(engine, './src/meta.mjs');
    expect(ns.m).toEqual(['file:///project/src/meta.mjs', '/project/src', '/project/src/meta.mjs', 'file:///project/src/other.mjs', 'node:fs']);
  });

  it('AC4: top-level await delays importers; require() of it throws ERR_REQUIRE_ASYNC_MODULE', async () => {
    const { engine } = engineWith({
      '/project/tla.mjs': "import { setTimeout } from 'node:timers';\nawait new Promise((r) => setTimeout(r, 20));\nexport const v = 'settled';",
      '/project/importer.mjs': "import { v } from './tla.mjs';\nexport const seen = v;",
      '/project/req.cjs': "module.exports = () => require('./tla2.mjs');",
      '/project/tla2.mjs': 'await 0;\nexport const x = 1;',
    });
    const t0 = Date.now();
    const ns = await imp(engine, './importer.mjs');
    expect(ns.seen).toBe('settled');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(15);
    const fn = engine.createRequire('/project/x.js')('./req.cjs') as () => unknown;
    expect(fn).toThrow(expect.objectContaining({ code: 'ERR_REQUIRE_ASYNC_MODULE' }));
  });

  it('AC5: require(esm) of a synchronous graph returns its namespace (and "module.exports" export)', () => {
    const { engine } = engineWith({
      '/project/lib.mjs': "import { dep } from './dep.mjs';\nexport const name = 'lib:' + dep;\nexport default function hello() { return 'hi'; }",
      '/project/dep.mjs': "export const dep = 'dep';",
      '/project/cjsish.mjs': "const fn = () => 'fn';\nexport { fn as 'module.exports' };",
    });
    const req = engine.createRequire('/project/x.js');
    const ns = req('./lib.mjs') as Record<string, unknown>;
    expect(ns.name).toBe('lib:dep');
    expect((ns.default as () => string)()).toBe('hi');
    expect((ns.default as { name: string }).name).toBe('hello');
    expect((req('./cjsish.mjs') as () => string)()).toBe('fn');
  });

  it('AC6: CommonJS named exports detected by the lexer are importable', async () => {
    const { engine } = engineWith({
      '/project/node_modules/cjs-pkg/package.json': '{"name":"cjs-pkg","main":"index.js"}',
      '/project/node_modules/cjs-pkg/index.js':
        "exports.a = 1;\nmodule.exports.b = 2;\nObject.defineProperty(exports, 'c', { enumerable: true, get() { return 3; } });\nObject.assign(module.exports, require('./more'));",
      '/project/node_modules/cjs-pkg/more.js': 'module.exports = { d: 4, e: 5 };',
      '/project/main.mjs': "import pkg, { a, b, c, d } from 'cjs-pkg';\nimport * as ns from 'cjs-pkg';\nexport const r = [a, b, c, d, pkg.e, Object.keys(ns).sort()];",
    });
    const ns = await imp(engine, './main.mjs');
    expect(ns.r).toEqual([1, 2, 3, 4, 5, ['a', 'b', 'c', 'd', 'default', 'e']]);
  });

  it('AC7: line numbers in stack traces are identical to the source (ESM + TypeScript)', async () => {
    const { engine } = engineWith({
      '/project/src/thrower.mts':
        "interface Opts {\n  depth: number;\n}\nimport { helper } from './helper.mjs';\nexport function run(o: Opts): never {\n  helper();\n  throw new Error(`depth ${o.depth}`);\n}\n",
      '/project/src/helper.mjs': 'export function helper() {}\n',
      '/project/main.mjs': "import { run } from './src/thrower.mts';\ntry { run({ depth: 1 }); } catch (e) { globalThis.__nnStack = e.stack; }",
    });
    await imp(engine, './main.mjs');
    const frames = parseStackFrames(G.__nnStack as string);
    expect(frames[0]).toMatchObject({ file: 'file:///project/src/thrower.mts', line: 7, column: 9 });
    expect(frames[1]).toMatchObject({ file: 'file:///project/main.mjs', line: 2 });
  });

  it('export forms: default expr/class/anon fn, re-exports, star, namespace re-export, string names, JSON', async () => {
    const { engine } = engineWith({
      '/project/defs.mjs': "export default function () { return 'anon'; }\nexport class K {}\nexport const { x, y: [z] } = { x: 1, y: [2] };",
      '/project/expr.mjs': 'export default 40 + 2;',
      '/project/agg.mjs':
        "export * from './defs.mjs';\nexport * as defsNs from './defs.mjs';\nexport { default as anon, K as Klass } from './defs.mjs';\nexport { default as answer } from './expr.mjs';\nimport data from './d.json';\nexport { data };\nconst v = 7;\nexport { v as 'a-b' };",
      '/project/d.json': '{"j":true}',
    });
    const ns = await imp(engine, './agg.mjs');
    expect((ns.anon as () => string)()).toBe('anon');
    expect((ns.anon as { name: string }).name).toBe('default');
    expect(ns.answer).toBe(42);
    expect(typeof ns.Klass).toBe('function');
    expect([ns.x, ns.z]).toEqual([1, 2]);
    expect('default' in ns).toBe(false);
    expect((ns.defsNs as Record<string, unknown>).x).toBe(1);
    expect(ns.data).toEqual({ j: true });
    expect(ns['a-b']).toBe(7);
  });

  it('dynamic import() from CJS and ESM; builtins as namespaces; misconfigured CJS with ESM syntax runs as ESM', async () => {
    const { engine } = engineWith({
      '/project/dyn.cjs': "module.exports = () => import('./target.mjs');",
      '/project/target.mjs': "export const t = 'T';\nexport const p = (await import('node:path')).default.join('a', 'b');",
      '/project/legacy.js': "export const legacy = 'esm-in-js';",
      '/project/node_modules/bad/index.js': "export default 'bad';",
    });
    const req = engine.createRequire('/project/x.js');
    const ns = await (req('./dyn.cjs') as () => Promise<Record<string, unknown>>)();
    expect([ns.t, ns.p]).toEqual(['T', 'a/b']);
    expect((req('./legacy.js') as Record<string, unknown>).legacy).toBe('esm-in-js');
    const bad = await imp(engine, 'bad');
    expect(bad.default).toBe('bad');
    await expect(imp(engine, './missing.mjs')).rejects.toMatchObject({ code: 'ERR_MODULE_NOT_FOUND' });
  });

  it('syntax errors become SyntaxError with file/line/column', async () => {
    const { engine } = engineWith({ '/project/bad.mjs': 'export const a = 1;\nlet x = ;\n' });
    const err = (await imp(engine, './bad.mjs').catch((e: unknown) => e)) as SyntaxError;
    expect(err).toBeInstanceOf(SyntaxError);
    expect(err.message).toBe("Unexpected token ';'");
    const loc = (err as unknown as Record<symbol, unknown>)[Symbol.for('novanode.sourceLocation')];
    expect(loc).toEqual({ file: '/project/bad.mjs', line: 2, column: 8 });
  });
});
