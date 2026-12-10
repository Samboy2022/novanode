/**
 * S4.4: spawn / exec / execFile / fork, execSync, parent kill, inherited stdio.
 */
import { afterEach, describe, expect, inject, it } from 'vitest';
import { bootKernel, lines, type BrowserKernel } from '../polyfills/kernel';

describe('S4.4 child_process', () => {
  const isolated = inject('isolated');
  const kernels: BrowserKernel[] = [];

  afterEach(() => {
    while (kernels.length > 0) kernels.pop()?.dispose();
  });

  async function boot(): Promise<BrowserKernel> {
    const k = await bootKernel(isolated, 'test-s4-4');
    kernels.push(k);
    return k;
  }

  it('AC1: execFile, exec and fork IPC', async () => {
    const k = await boot();
    k.volume.apply({
      op: 'write',
      path: '/project/kid.js',
      data: new TextEncoder().encode(
        ['process.on("message", (m) => { if (m === "ping") process.send("pong"); });', 'process.send("ready");', ''].join('\n'),
      ),
    });
    const code = [
      "const cp = require('node:child_process');",
      "cp.execFile('node', ['-p', '3'], (err, out) => {",
      "  console.log('file', JSON.stringify(out));",
      "  cp.exec('node -p \"1+1\"', (err2, out2) => {",
      "    console.log('exec', JSON.stringify(out2));",
      "    const child = cp.fork('/project/kid.js');",
      "    child.on('message', (m) => {",
      "      console.log('ipc', m);",
      "      if (m === 'ready') child.send('ping');",
      "      if (m === 'pong') process.exit(0);",
      '    });',
      '  });',
      '});',
      "setTimeout(() => { console.log('timeout'); process.exit(2); }, 15000);",
    ].join('\n');
    const result = await k.run(code);
    const out = lines(result.stdout);
    expect(out).toContain('file "3\\n"');
    expect(out).toContain('exec "2\\n"');
    expect(out).toContain('ipc ready');
    expect(out).toContain('ipc pong');
    expect(result.code).toBe(0);
  }, 30_000);

  it('AC2: execSync returns 2 in full mode and ERR_SYNC_UNAVAILABLE when degraded', async () => {
    const k = await boot();
    const code = [
      "const { execSync } = require('node:child_process');",
      'try {',
      "  process.stdout.write('OUT:' + execSync('node -p 1+1'));",
      '} catch (e) {',
      "  console.log('ERR', e.code);",
      '}',
    ].join('\n');
    const result = await k.run(code);
    if (isolated) expect(result.stdout).toBe('OUT:2\n');
    else expect(lines(result.stdout)[0]).toBe('ERR ERR_SYNC_UNAVAILABLE');
  }, 30_000);

  it('AC3: killing a parent kills a normal child and leaves a detached unref child', async () => {
    const k = await boot();
    const spawnParent = async (source: string) => {
      const node = await k.pm.spawn('node', ['-e', source]);
      const reader = node.output.getReader();
      const decoder = new TextDecoder();
      let text = '';
      const pump = (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) text += decoder.decode(value);
        }
      })();
      for (let i = 0; i < 100 && !text.includes('childpid'); i++) await new Promise((r) => setTimeout(r, 50));
      return { node, text: () => text, pump };
    };

    const held = await spawnParent(
      [
        "const { spawn } = require('node:child_process');",
        "const c = spawn('node', ['-e', 'setInterval(() => {}, 1000)']);",
        "c.on('spawn', () => console.log('childpid', c.pid));",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const heldPid = Number(/childpid (\d+)/.exec(held.text())?.[1]);
    expect(heldPid).toBeGreaterThan(0);
    k.pm.kill(held.node.pid, 'SIGKILL');
    await held.node.exit;
    expect(k.pm.get(heldPid)?.status).not.toBe('running');

    const detached = await spawnParent(
      [
        "const { spawn } = require('node:child_process');",
        "const c = spawn('node', ['-e', 'setInterval(() => {}, 1000)'], { detached: true });",
        'c.unref();',
        "c.on('spawn', () => console.log('childpid', c.pid));",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const detachedPid = Number(/childpid (\d+)/.exec(detached.text())?.[1]);
    expect(detachedPid).toBeGreaterThan(0);
    k.pm.kill(detached.node.pid, 'SIGKILL');
    await detached.node.exit;
    expect(k.pm.get(detachedPid)?.status).toBe('running');
    k.pm.kill(detachedPid, 'SIGKILL');
  }, 30_000);

  it("AC4: stdio inherit forwards the child's lines in order", async () => {
    const k = await boot();
    const code = [
      "const { spawn } = require('node:child_process');",
      "const c = spawn('node', ['-e', 'console.log(\"A\"); console.log(\"B\")'], { stdio: 'inherit' });",
      "c.on('exit', (code) => console.log('parent', code));",
    ].join('\n');
    const out = lines((await k.run(code)).stdout);
    expect(out[0]).toBe('A');
    expect(out[1]).toBe('B');
    expect(out[2]).toBe('parent 0');
  }, 20_000);
});
