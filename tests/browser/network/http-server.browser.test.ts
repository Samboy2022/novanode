/**
 * S7.1 in a real worker: listen, in-kernel GET, EADDRINUSE, listen(0), and exit releasing the port.
 * No Service Worker. The kernel's PortRegistry is the only router.
 */
import { afterEach, describe, expect, inject, it } from 'vitest';
import { bootKernel, lines, type BrowserKernel } from '../polyfills/kernel';

describe('S7.1 http server', () => {
  const isolated = inject('isolated');
  const kernels: BrowserKernel[] = [];

  afterEach(() => {
    while (kernels.length > 0) kernels.pop()?.dispose();
  });

  async function boot(): Promise<BrowserKernel> {
    const k = await bootKernel(isolated, 'test-s7-1');
    kernels.push(k);
    return k;
  }

  it('AC1–AC3: listen, a second bind is EADDRINUSE, and GET is served in-kernel', async () => {
    const k = await boot();
    const ready: Array<{ port: number; url: string }> = [];
    k.pm.ports.on('server-ready', (event: { port: number; url: string }) => ready.push(event));
    const code = [
      "const http = require('node:http');",
      'const a = http.createServer((req, res) => { res.end("hello " + req.url); });',
      'const b = http.createServer();',
      "b.on('error', (err) => console.log('err', err.code));",
      'a.listen(3000, () => {',
      "  console.log('addr', a.address().port);",
      "  http.get('http://127.0.0.1:3000/world', (res) => {",
      "    res.setEncoding('utf8');",
      "    let body = '';",
      "    res.on('data', (c) => { body += c; });",
      "    res.on('end', () => { console.log('res', res.statusCode, body); b.listen(3000); });",
      '  });',
      '});',
      "setTimeout(() => { console.log('timeout'); process.exit(2); }, 8000);",
    ].join('\n');
    const out = lines((await k.run(code)).stdout);
    expect(out).toContain('addr 3000');
    expect(out).toContain('res 200 hello /world');
    expect(out).toContain('err EADDRINUSE');
    expect(ready.some((event) => event.port === 3000 && event.url.includes('3000'))).toBe(true);
  }, 20_000);

  it('AC2: listen(0) takes the first free port at or above 3000', async () => {
    const k = await boot();
    const code = [
      "const http = require('node:http');",
      'const s = http.createServer();',
      "s.listen(0, () => { console.log('auto', s.address().port); s.close(); });",
    ].join('\n');
    const out = lines((await k.run(code)).stdout);
    expect(Number(out[0]?.split(' ')[1])).toBeGreaterThanOrEqual(3000);
  });

  it('AC4: process exit releases the port and emits server-close', async () => {
    const k = await boot();
    const closed: number[] = [];
    k.pm.ports.on('server-close', (event: { port: number }) => closed.push(event.port));
    const code = [
      "const http = require('node:http');",
      'http.createServer().listen(3210, () => console.log("up"));',
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const node = await k.pm.spawn('node', ['-e', code]);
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
    for (let i = 0; i < 100 && !text.includes('up'); i++) await new Promise((r) => setTimeout(r, 50));
    expect(k.pm.ports.owner(3210)).toBe(node.pid);
    k.pm.kill(node.pid, 'SIGKILL');
    await node.exit;
    await pump;
    expect(k.pm.ports.owner(3210)).toBeUndefined();
    expect(closed).toContain(3210);
  }, 20_000);
});
