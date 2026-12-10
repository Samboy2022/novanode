/**
 * S6.2–S6.5 in a real worker: `fs`, `path`, `crypto`, `zlib`, `stream`, `child_process`.
 *
 * The unit tier proves the logic against real Node (15 §1); these ACs prove the parts that only a
 * browser can: `fs` reading through `SharedVFSReader` and writing through `SyncChannel`, `crypto`
 * using the platform CSPRNG, and a child process being a real second worker.
 */
import { afterEach, describe, expect, inject, it } from 'vitest';
import { bootKernel, lines, type BrowserKernel } from './kernel';

describe('S6.2 fs in a worker', () => {
  const isolated = inject('isolated');
  const kernels: BrowserKernel[] = [];

  afterEach(() => {
    while (kernels.length > 0) kernels.pop()?.dispose();
  });

  async function boot(): Promise<BrowserKernel> {
    const k = await bootKernel(isolated, 'test-s6-2');
    kernels.push(k);
    return k;
  }

  it('AC1: write/read/append round-trip through the kernel volume', async () => {
    const k = await boot();
    const code = [
      "const fs = require('node:fs');",
      "fs.writeFileSync('/project/a.txt', 'hello');",
      "fs.appendFileSync('/project/a.txt', ' world');",
      "console.log(fs.readFileSync('/project/a.txt', 'utf8'));",
      "console.log(fs.existsSync('/project/a.txt'), fs.existsSync('/project/nope'));",
      "const st = fs.statSync('/project/a.txt');",
      "console.log(st.isFile(), st.size);",
    ].join('\n');
    if (!isolated) {
      const failed = await k.run(code);
      expect(failed.stdout).toContain('ERR_SYNC_UNAVAILABLE');
      return;
    }
    const out = lines((await k.run(code)).stdout);
    expect(out[0]).toBe('hello world');
    expect(out[1]).toBe('true false');
    expect(out[2]).toBe('true 11');
    // The write really landed in the kernel's single-writer volume (golden rule 1).
    expect(new TextDecoder().decode(k.volume.readFile('/project/a.txt'))).toBe('hello world');
  });

  it.skipIf(!isolated)('AC2: directories, symlinks and realpath work against the shared filesystem', async () => {
    const k = await boot();
    const code = [
      "const fs = require('node:fs');",
      "fs.mkdirSync('/project/d/e', { recursive: true });",
      "fs.writeFileSync('/project/d/e/f.txt', 'x');",
      "fs.symlinkSync('/project/d/e/f.txt', '/project/link.txt');",
      "console.log(fs.readdirSync('/project/d').join(','));",
      "console.log(fs.readlinkSync('/project/link.txt'));",
      "console.log(fs.realpathSync('/project/link.txt'));",
      "console.log(fs.readFileSync('/project/link.txt', 'utf8'));",
      "const st = fs.lstatSync('/project/link.txt');",
      "console.log(st.isSymbolicLink());",
    ].join('\n');
    const out = lines((await k.run(code)).stdout);
    expect(out[0]).toBe('e');
    expect(out[1]).toBe('/project/d/e/f.txt');
    expect(out[2]).toBe('/project/d/e/f.txt');
    expect(out[3]).toBe('x');
    expect(out[4]).toBe('true');
  });

  it.skipIf(!isolated)('AC3: descriptors keep inode identity across unlink, and fs/promises works', async () => {
    const k = await boot();
    const code = [
      "const fs = require('node:fs');",
      "fs.writeFileSync('/project/fd.txt', 'abcdef');",
      "const fd = fs.openSync('/project/fd.txt', 'r');",
      "const buf = Buffer.alloc(3);",
      "fs.readSync(fd, buf);",
      "console.log(buf.toString());",
      "fs.unlinkSync('/project/fd.txt');",
      // The descriptor still works after unlink, as on Linux.
      "const buf2 = Buffer.alloc(3);",
      "fs.readSync(fd, buf2);",
      "console.log(buf2.toString(), fs.fstatSync(fd).size);",
      "fs.closeSync(fd);",
      "(async () => {",
      "  const fsp = require('node:fs/promises');",
      "  await fsp.writeFile('/project/p.txt', 'promise');",
      "  console.log(await fsp.readFile('/project/p.txt', 'utf8'));",
      "})().catch(e => { console.log('ERR', e.message); process.exit(1); });",
    ].join('\n');
    const result = await k.run(code);
    const out = lines(result.stdout);
    expect(out[0]).toBe('abc');
    expect(out[1]).toBe('def 6');
    expect(out[2]).toBe('promise');
    expect(result.code).toBe(0);
  });

  it.skipIf(!isolated)('AC4: fs.watch reports a change written by the kernel', async () => {
    const k = await boot();
    // The watch is registered by the guest; the change is applied by the kernel afterwards, which is
    // what a second process (or the host SDK) would do.
    const code = [
      "const fs = require('node:fs');",
      "fs.writeFileSync('/project/w.txt', 'v1');",
      "const w = fs.watch('/project/w.txt');",
      "w.on('change', (ev, f) => { console.log('changed', ev, f); process.exit(0); });",
      "w.on('rename', (ev, f) => { console.log('renamed', ev, f); process.exit(0); });",
      "console.log('watching');",
      // Keep the loop alive; the kernel writes shortly after.
      "setTimeout(() => { console.log('timeout'); process.exit(2); }, 5000);",
    ].join('\n');
    const node = await k.pm.spawn('node', ['-e', code]);
    const handle = node;
    // Wait until the kernel actually holds the watch, then change the file from the kernel side.
    for (let i = 0; i < 100 && k.pm.watchCount(node.pid) === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(k.pm.watchCount(node.pid), 'kernel did not register the watch').toBeGreaterThan(0);
    k.volume.apply({ op: 'write', path: '/project/w.txt', data: new TextEncoder().encode('v2') });
    await new Promise((r) => setTimeout(r, 100));
    const text = await handle.output.text();
    expect(text).toContain('watching');
    expect(text).toContain('changed');
    expect(await handle.exit).toBe(0);
  }, 20_000);
});
