/**
 * S6.4 in a real worker: backpressure, Web Stream interop, promise rejection.
 */
import { afterEach, describe, expect, inject, it } from 'vitest';
import { bootKernel, lines, type BrowserKernel } from './kernel';

describe('S6.4 streams', () => {
  const isolated = inject('isolated');
  const kernels: BrowserKernel[] = [];

  afterEach(() => {
    while (kernels.length > 0) kernels.pop()?.dispose();
  });

  async function run(code: string): Promise<string> {
    const k = await bootKernel(isolated, 'test-s6-4');
    kernels.push(k);
    return (await k.run(code)).stdout;
  }

  it('AC1: pipeline moves 50 MiB without holding the whole buffer', async () => {
    const out = lines(
      await run(
        [
          "const { Readable, Writable, pipeline } = require('node:stream');",
          'const HWM = 64 * 1024;',
          'const TOTAL = 50 * 1024 * 1024;',
          'let produced = 0;',
          'let outstanding = 0;',
          'let maxOutstanding = 0;',
          'const src = new Readable({',
          '  highWaterMark: HWM,',
          '  read() {',
          '    if (produced >= TOTAL) { this.push(null); return; }',
          '    const n = Math.min(HWM, TOTAL - produced);',
          '    produced += n;',
          '    outstanding += n;',
          '    if (outstanding > maxOutstanding) maxOutstanding = outstanding;',
          '    this.push(Buffer.alloc(n, 7));',
          '  },',
          '});',
          'const dest = new Writable({',
          '  highWaterMark: HWM,',
          '  write(chunk, _enc, cb) { outstanding -= chunk.length; cb(); },',
          '});',
          "pipeline(src, dest, (err) => console.log(err ? 'ERR ' + err.message : 'ok', produced, maxOutstanding));",
        ].join('\n'),
      ),
    );
    expect(out[0]?.startsWith('ok 52428800 ')).toBe(true);
    const max = Number(out[0]?.split(' ')[2]);
    // Two streams, each allowed one highWaterMark, plus the chunk currently in `write`.
    expect(max).toBeLessThanOrEqual(64 * 1024 * 4);
    expect(max).toBeGreaterThan(0);
  }, 60_000);

  it('AC2: Readable.fromWeb and toWeb round-trip bytes', async () => {
    const out = lines(
      await run(
        [
          "const { Readable } = require('node:stream');",
          'const keep = setInterval(() => {}, 1000);',
          'const web = new ReadableStream({',
          '  start(controller) {',
          "    controller.enqueue(new TextEncoder().encode('abc'));",
          '    controller.close();',
          '  },',
          '});',
          'const node = Readable.fromWeb(web);',
          "const chunks = [];",
          "node.on('data', (c) => chunks.push(Buffer.from(c).toString()));",
          "node.on('end', () => {",
          "  const back = Readable.toWeb(Readable.from([Buffer.from('xyz')]));",
          '  const reader = back.getReader();',
          '  reader.read().then((r) => { clearInterval(keep); console.log(chunks.join("") + new TextDecoder().decode(r.value)); });',
          '});',
        ].join('\n'),
      ),
    );
    expect(out[0]).toBe('abcxyz');
  });

  it('AC3: stream/promises.pipeline rejects when the source errors', async () => {
    const out = lines(
      await run(
        [
          "const { Readable, PassThrough } = require('node:stream');",
          "const { pipeline } = require('node:stream/promises');",
          'const src = new Readable({ read() { this.destroy(new Error("boom")); } });',
          "pipeline(src, new PassThrough()).then(() => console.log('ok'), (err) => console.log('rej', err.message));",
        ].join('\n'),
      ),
    );
    expect(out[0]).toBe('rej boom');
  });
});
