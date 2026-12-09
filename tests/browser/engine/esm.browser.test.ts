import { afterEach, describe, expect, inject, it } from 'vitest';
import { isJsc, nodeEnv, type NodeEnv } from './helpers';

describe('S5.3 ESM with live bindings, import.meta and TLA (in a Process Worker)', () => {
  const isolated = inject('isolated');
  const envs: NodeEnv[] = [];
  afterEach(() => {
    while (envs.length) envs.pop()!.dispose();
  });
  const env = async (files: Record<string, string>) => {
    const e = await nodeEnv(isolated, files);
    envs.push(e);
    return e;
  };

  it('AC1: live bindings', async () => {
    const e = await env({
      '/project/counter.mjs': 'export let count = 0;\nexport const inc = () => { count += 1; };',
      '/project/main.mjs': "import { count, inc } from './counter.mjs';\nconsole.log(count); inc(); inc(); console.log(count);",
    });
    const r = await e.run('node', ['main.mjs']);
    expect([r.stdout, r.stderr, r.code]).toEqual(['0\n2\n', '', 0]);
  });

  it('AC2: circular imports evaluate in spec order (Node test-esm-cyclic-dynamic-import ordering)', async () => {
    const e = await env({
      '/project/a.mjs': "import './b.mjs';\nconsole.log('a');\nexport function fa() { return 'fa'; }",
      '/project/b.mjs': "import { fa } from './a.mjs';\nimport './c.mjs';\nconsole.log('b', typeof fa);",
      '/project/c.mjs': "console.log('c');",
      '/project/main.mjs': "import './a.mjs';\nimport { fa } from './a.mjs';\nconsole.log('main', fa());",
    });
    const r = await e.run('node', ['main.mjs']);
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe('c\nb function\na\nmain fa\n');
  });

  it('AC3: import.meta.url / dirname / filename / resolve()', async () => {
    const e = await env({
      '/project/src/meta.mjs': "console.log(JSON.stringify([import.meta.url, import.meta.dirname, import.meta.filename, import.meta.resolve('./x.mjs')]));",
      '/project/src/x.mjs': '',
    });
    const r = await e.run('node', ['src/meta.mjs']);
    expect(JSON.parse(r.stdout)).toEqual(['file:///project/src/meta.mjs', '/project/src', '/project/src/meta.mjs', 'file:///project/src/x.mjs']);
  });

  it('AC4: TLA delays importers; require() of it throws ERR_REQUIRE_ASYNC_MODULE', async () => {
    const e = await env({
      '/project/slow.mjs': "console.log('slow start');\nawait new Promise((r) => setTimeout(r, 50));\nconsole.log('slow end');\nexport const v = 1;",
      '/project/main.mjs': "import { v } from './slow.mjs';\nconsole.log('main', v);",
      '/project/req.cjs': "try { require('./slow.mjs'); } catch (e) { console.log(e.code); }",
    });
    const r = await e.run('node', ['main.mjs']);
    expect(r.stdout).toBe('slow start\nslow end\nmain 1\n');
    expect(r.ms).toBeGreaterThanOrEqual(45);
    const q = await e.run('node', ['req.cjs']);
    expect(q.stdout).toBe('ERR_REQUIRE_ASYNC_MODULE\n');
  });

  it('AC5: require(esm) of a synchronous graph returns the namespace', async () => {
    const e = await env({
      '/project/lib.mjs': "export const name = 'lib';\nexport default 42;",
      '/project/main.cjs': "const ns = require('./lib.mjs');\nconsole.log(ns.name, ns.default, Object.prototype.toString.call(ns));",
    });
    const r = await e.run('node', ['main.cjs']);
    expect(r.stdout).toBe('lib 42 [object Module]\n');
  });

  it.runIf(isolated)('AC6: CommonJS named exports detected by the lexer are importable from node_modules', async () => {
    const e = await env({
      '/project/node_modules/cjs-pkg/package.json': '{"name":"cjs-pkg","version":"1.0.0","main":"lib/index.js"}',
      '/project/node_modules/cjs-pkg/lib/index.js': "exports.x = 'x';\nObject.defineProperty(exports, 'y', { enumerable: true, value: 'y' });\nmodule.exports.z = () => 'z';",
      '/project/main.mjs': "import pkg, { x, y, z } from 'cjs-pkg';\nconsole.log(x, y, z(), typeof pkg);",
    });
    const r = await e.run('node', ['main.mjs']);
    expect([r.stdout, r.stderr]).toEqual(['x y z object\n', '']);
  });

  it.runIf(!isolated)('degraded mode: sync require of a lazy node_modules file fails loudly (07 §3.4)', async () => {
    const e = await env({
      '/project/node_modules/cjs-pkg/index.js': "exports.x = 'x';",
      '/project/main.js': "try { require('cjs-pkg'); } catch (e) { console.log(e.code); }",
    });
    const r = await e.run('node', ['main.js']);
    expect(r.stdout).toBe('ERR_SYNC_UNAVAILABLE\n');
  });

  it('AC7: stack line numbers identical to the source (TypeScript + ESM)', async () => {
    const e = await env({
      '/project/src/service.ts': "type Id = string;\ninterface Svc {\n  run(id: Id): void;\n}\nexport const svc: Svc = {\n  run(id: Id): void {\n    throw new Error(`bad ${id}`);\n  },\n};\n",
      '/project/main.ts': "import { svc } from './src/service.ts';\nsvc.run('42');\n",
    });
    const r = await e.run('node', ['main.ts']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Error: bad 42');
    if (isJsc) return;
    expect(r.stderr).toMatch(/^\/project\/src\/service\.ts:7\n {4}throw new Error\(`bad \$\{id\}`\);\n {4}\^\n/);
    expect(r.stderr).toMatch(/file:\/\/\/project\/src\/service\.ts:7:11/);
    // Line exact; the column on a line that uses an imported binding shifts (`svc` → `__m0.svc`, 09 §4.4).
    expect(r.stderr).toMatch(/file:\/\/\/project\/main\.ts:2:\d+/);
    expect(r.stderr).not.toContain('.next (<anonymous>)');
  });
});
