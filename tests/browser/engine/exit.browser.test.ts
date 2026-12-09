import { afterEach, describe, expect, inject, it } from 'vitest';
import { NODE_VERSION } from '../../../src/shared/constants';
import { isJsc, nodeEnv, type NodeEnv } from './helpers';

describe('S5.6 EventLoopTracker and Node exit semantics (in a Process Worker)', () => {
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

  it('AC1: a script with only setTimeout(…, 100) exits after ~100 ms with code 0', async () => {
    const e = await env({ '/project/t.js': "setTimeout(() => console.log('tick'), 100);" });
    const r = await e.run('node', ['t.js']);
    expect([r.stdout, r.code]).toEqual(['tick\n', 0]);
    expect(r.ms).toBeGreaterThanOrEqual(95);
    expect(r.ms).toBeLessThan(2000);
    const quick = await e.run('node', ['-e', 'Promise.resolve().then(() => console.log("micro"))']);
    expect([quick.stdout, quick.code]).toEqual(['micro\n', 0]);
  });

  it('AC2: a ref\'d handle keeps the process alive; unref() lets it exit (http.Server re-verified in Phase 7)', async () => {
    const e = await env({
      '/project/stdin.js': "process.stdin.on('data', (d) => console.log('got', d.length));\nprocess.stdin.on('end', () => console.log('end'));",
      '/project/unref.js': "const t = setInterval(() => {}, 1000);\nt.unref();\nconsole.log(t.hasRef());",
    });
    const s = await e.run('node', ['stdin.js'], { stdin: 'abc' });
    expect([s.stdout, s.code]).toEqual(['got 3\nend\n', 0]);
    const u = await e.run('node', ['unref.js']);
    expect([u.stdout, u.code]).toEqual(['false\n', 0]);
    expect(u.ms).toBeLessThan(900);
  });

  it('AC3: beforeExit can schedule more work; process.exit(3) skips beforeExit and exits 3', async () => {
    const e = await env({
      '/project/before.js': "let n = 0;\nprocess.on('beforeExit', (code) => { console.log('beforeExit', code, n); if (n++ === 0) setTimeout(() => console.log('more work'), 10); });\nprocess.on('exit', (code) => console.log('exit', code));",
      '/project/exit3.js': "process.on('beforeExit', () => console.log('never'));\nprocess.on('exit', (c) => console.log('exit', c));\nsetTimeout(() => console.log('never either'), 50);\nprocess.exit(3);\nconsole.log('not reached');",
    });
    const b = await e.run('node', ['before.js']);
    expect(b.stdout).toBe('beforeExit 0 0\nmore work\nbeforeExit 0 1\nexit 0\n');
    expect(b.code).toBe(0);
    const x = await e.run('node', ['exit3.js']);
    expect([x.stdout, x.code]).toEqual(['exit 3\n', 3]);
  });

  it('AC4: uncaught exceptions and unhandled rejections print Node-style output and exit 1', async () => {
    const e = await env({
      '/project/throw.js': "\nfunction fail() {\n  throw new TypeError('nope');\n}\nsetTimeout(fail, 1);",
      '/project/reject.mjs': "await Promise.resolve();\nPromise.reject(new RangeError('rejected'));",
      '/project/reject-str.js': "Promise.reject('plain');",
      '/project/handled.js': "process.on('unhandledRejection', (r) => console.log('handled', r));\nPromise.reject('x');",
    });
    const t = await e.run('node', ['throw.js']);
    expect(t.code).toBe(1);
    expect(t.stderr).toContain('TypeError: nope');
    expect(t.stderr.endsWith(`\nNode.js ${NODE_VERSION}\n`)).toBe(true);
    if (!isJsc) expect(t.stderr).toMatch(/^\/project\/throw\.js:3\n {2}throw new TypeError\('nope'\);\n {2}\^\n\nTypeError: nope\n {4}at Timeout\.fail \[as _onTimeout\] \(\/project\/throw\.js:3:9\)/);

    const r = await e.run('node', ['reject.mjs']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('RangeError: rejected');
    const s = await e.run('node', ['reject-str.js']);
    expect(s.code).toBe(1);
    expect(s.stderr).toContain('The promise rejected with the reason "plain".');
    expect(s.stderr).toContain("code: 'ERR_UNHANDLED_REJECTION'");
    const h = await e.run('node', ['handled.js']);
    expect([h.stdout, h.code]).toEqual(['handled x\n', 0]);
  });

  it('unsettled top-level await exits 13 with a warning', async () => {
    const e = await env({ '/project/hang.mjs': 'await new Promise(() => {});' });
    const r = await e.run('node', ['hang.mjs']);
    expect(r.code).toBe(13);
    expect(r.stderr).toContain('Warning: Detected unsettled top-level await at file:///project/hang.mjs');
  });
});
