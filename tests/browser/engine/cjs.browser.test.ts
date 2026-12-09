import { afterEach, describe, expect, inject, it } from 'vitest';
import { isJsc, nodeEnv, type NodeEnv } from './helpers';

describe('S5.2 CommonJS loader and module registry (in a Process Worker)', () => {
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

  it('AC1: circular require returns the partially filled exports', async () => {
    const e = await env({
      '/project/a.js': "exports.early = 1;\nconst b = require('./b');\nexports.late = 2;\nconsole.log(JSON.stringify({ a: module.exports, b }));",
      '/project/b.js': "const a = require('./a');\nexports.sawFromA = Object.keys(a);",
    });
    const r = await e.run('node', ['a.js']);
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual({ a: { early: 1, late: 2 }, b: { sawFromA: ['early'] } });
    expect(r.code).toBe(0);
  });

  it('AC2: require.resolve, require.resolve.paths, require.cache deletion and module.children', async () => {
    const e = await env({
      '/project/lib/n.js': 'module.exports = { id: Math.random() };',
      '/project/main.js': [
        "const first = require('./lib/n');",
        "const key = require.resolve('./lib/n');",
        'delete require.cache[key];',
        "const second = require('./lib/n');",
        'console.log(JSON.stringify({ key, paths: require.resolve.paths("x").slice(0, 2), rel: require.resolve.paths("./y"),',
        "  fresh: first !== second, children: module.children.map((c) => c.id), main: require.main === module, fs: require.resolve('node:fs') }));",
      ].join('\n'),
    });
    const r = await e.run('node', ['main.js']);
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual({
      key: '/project/lib/n.js',
      paths: ['/project/node_modules', '/node_modules'],
      rel: ['/project'],
      fresh: true,
      children: ['/project/lib/n.js', '/project/lib/n.js'],
      main: true,
      fs: 'node:fs',
    });
  });

  it('AC3: JSON loads as an object; invalid JSON reports the file path', async () => {
    const e = await env({
      '/project/data.json': '{"list":[1,2,3]}',
      '/project/bad.json': '{ "x": nope }',
      '/project/main.js': "console.log(require('./data.json').list.length);\nrequire('./bad.json');",
    });
    const r = await e.run('node', ['main.js']);
    expect(r.stdout).toBe('3\n');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('SyntaxError: /project/bad.json: ');
    expect(r.stderr).not.toMatch(/https?:\/\//);
  });

  it('AC4: error stacks show the real file path and line via sourceURL', async () => {
    const e = await env({
      '/project/src/fail.js': "// first line\n\nfunction explode() {\n  throw new Error('kaboom');\n}\nmodule.exports = explode;",
      '/project/main.js': "const explode = require('./src/fail');\ntry { explode(); } catch (err) { console.log(err.stack.split('\\n').find((l) => l.includes('explode'))); }",
    });
    const r = await e.run('node', ['main.js']);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('explode');
    if (isJsc) return; // JSC: "explode@" (no locations for eval'd code)
    // V8: "    at explode (/project/src/fail.js:4:9)"; Gecko: "explode@/project/src/fail.js:4:9"
    expect(r.stdout).toMatch(/explode.*\/project\/src\/fail\.js:4:9/);
  });
});
