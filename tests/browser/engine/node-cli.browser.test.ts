import { afterEach, describe, expect, inject, it } from 'vitest';
import { NODE_VERSION } from '../../../src/shared/constants';
import { nodeEnv, type NodeEnv } from './helpers';

describe('P5.T7 node CLI flags (FR-5.9) and S4.2 AC1 re-verification', () => {
  const isolated = inject('isolated');
  const envs: NodeEnv[] = [];
  afterEach(() => {
    while (envs.length) envs.pop()!.dispose();
  });
  const env = async (files: Record<string, string> = {}) => {
    const e = await nodeEnv(isolated, files);
    envs.push(e);
    return e;
  };

  it("S4.2 AC1: spawn('node', ['-e', 'console.log(1)']) → '1\\n', exit 0", async () => {
    const e = await env();
    const r = await e.run('node', ['-e', 'console.log(1)']);
    expect([r.stdout, r.stderr, r.code]).toEqual(['1\n', '', 0]);
  });

  it('-e / -p / argv / execArgv / --input-type=module / module detection in -e', async () => {
    const e = await env({ '/project/m.mjs': 'export const v = 7;' });
    const a = await e.run('node', ['-e', 'console.log(JSON.stringify([process.argv, process.execArgv, __filename, typeof require]))', 'x', 'y']);
    expect(JSON.parse(a.stdout)).toEqual([['/usr/local/bin/node', 'x', 'y'], ['-e', 'console.log(JSON.stringify([process.argv, process.execArgv, __filename, typeof require]))'], '[eval]', 'function']);
    expect((await e.run('node', ['-p', '[1, 2].length + 40'])).stdout).toBe('42\n');
    expect((await e.run('node', ['--input-type=module', '-e', "import { v } from './m.mjs'; console.log(v, import.meta.url)"])).stdout).toBe('7 file:///project/[eval1]\n');
    expect((await e.run('node', ['-e', "const { v } = await import('./m.mjs'); console.log(v)"])).stdout).toBe('7\n');
    const bad = await e.run('node', ['--input-type=module', '-p', '1']);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('--print cannot be used with ESM input');
  });

  it('--require / --import preloads, NODE_OPTIONS, --conditions', async () => {
    const e = await env({
      '/project/pre.cjs': "globalThis.order = ['pre'];",
      '/project/pre.mjs': "globalThis.order.push('import');",
      '/project/main.js': "globalThis.order.push('main');\nconsole.log(globalThis.order.join(','));",
      '/project/c.mjs': "import v from '#v';\nconsole.log(v);",
      '/project/package.json': '{"imports":{"#v":{"development":"./dev.mjs","default":"./prod.mjs"}}}',
      '/project/dev.mjs': "export default 'dev';",
      '/project/prod.mjs': "export default 'prod';",
    });
    expect((await e.run('node', ['-r', './pre.cjs', '--import', './pre.mjs', 'main.js'])).stdout).toBe('pre,import,main\n');
    expect((await e.run('node', ['main.js'], { env: { NODE_OPTIONS: '--require ./pre.cjs' } })).stdout).toBe('pre,main\n');
    expect((await e.run('node', ['c.mjs'])).stdout).toBe('prod\n');
    expect((await e.run('node', ['-C', 'development', 'c.mjs'])).stdout).toBe('dev\n');
  });

  it('node file.ts runs TypeScript directly; shebang scripts and PATH .bin shims run as node', async () => {
    const e = await env({
      '/project/hello.ts': "const greet = (name: string): string => `hello ${name}`;\nconsole.log(greet(process.argv[2] ?? 'world'));",
      '/project/tool.js': "#!/usr/bin/env node\nconsole.log('tool', process.argv.slice(2).join(' '));",
      '/project/node_modules/.bin/mytool': "#!/usr/bin/env node\nconsole.log('bin', process.argv[1]);",
    });
    expect((await e.run('node', ['hello.ts', 'ts'])).stdout).toBe('hello ts\n');
    e.volume.apply({ op: 'chmod', path: '/project/tool.js', mode: 0o755 });
    expect((await e.run('./tool.js', ['a', 'b'])).stdout).toBe('tool a b\n');
    if (isolated) {
      e.volume.apply({ op: 'chmod', path: '/project/node_modules/.bin/mytool', mode: 0o755 });
      expect((await e.run('mytool', [])).stdout).toBe('bin /project/node_modules/.bin/mytool\n');
    }
  });

  it('--version, --help, bad options (exit 9), missing script, stdin script', async () => {
    const e = await env();
    expect((await e.run('node', ['--version'])).stdout).toBe(`${NODE_VERSION}\n`);
    expect((await e.run('node', ['-h'])).stdout).toContain('Usage: node [options]');
    const bad = await e.run('node', ['--definitely-not-a-flag']);
    expect([bad.code, bad.stderr]).toEqual([9, '/usr/local/bin/node: bad option: --definitely-not-a-flag\n']);
    const missing = await e.run('node', ['missing.js']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Error: Cannot find module '/project/missing.js'");
    expect(missing.stderr).toContain("code: 'MODULE_NOT_FOUND'");
    const piped = await e.run('node', ['-'], { stdin: 'console.log("from stdin", 6 * 7)' });
    expect(piped.stdout).toBe('from stdin 42\n');
  });
});
