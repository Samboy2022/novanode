/**
 * P6.T9: the extra built-ins tools actually import.
 */
import { afterEach, describe, expect, inject, it } from 'vitest';
import { bootKernel, lines, type BrowserKernel } from './kernel';

describe('P6.T9 extra built-ins', () => {
  const isolated = inject('isolated');
  const kernels: BrowserKernel[] = [];

  afterEach(() => {
    while (kernels.length > 0) kernels.pop()?.dispose();
  });

  it('async_hooks, dns, vm, v8, punycode, diagnostics_channel and constants', async () => {
    const k = await bootKernel(isolated, 'test-s6-9');
    kernels.push(k);
    const code = [
      "const { AsyncLocalStorage } = require('node:async_hooks');",
      'const als = new AsyncLocalStorage();',
      "als.run('ctx', async () => {",
      '  await Promise.resolve();',
      "  console.log('als', als.getStore());",
      '});',
      "const dns = require('node:dns');",
      "dns.lookup('localhost', (err, addr) => console.log('dns', err && err.code, addr));",
      "dns.lookup('nope.invalid', (err) => console.log('dnserr', err && err.code));",
      "console.log('vm', require('node:vm').runInNewContext('1+1'));",
      "const v8 = require('node:v8');",
      "console.log('v8', typeof v8.getHeapStatistics().total_heap_size);",
      "console.log('ser', v8.deserialize(v8.serialize({ n: 1 })).n);",
      "console.log('puny', require('node:punycode').toASCII('bücher'));",
      "const dc = require('node:diagnostics_channel');",
      "const ch = dc.channel('nn');",
      "ch.subscribe((m) => console.log('dc', m.ok));",
      'ch.publish({ ok: 1 });',
      "console.log('ro', typeof require('node:constants').O_RDONLY);",
      "console.log('perf', typeof require('node:perf_hooks').performance.now);",
    ].join('\n');
    const out = lines((await k.run(code)).stdout);
    expect(out).toContain('als ctx');
    expect(out).toContain('dns null 127.0.0.1');
    expect(out).toContain('dnserr ENOTFOUND');
    expect(out).toContain('vm 2');
    expect(out).toContain('v8 number');
    expect(out).toContain('ser 1');
    expect(out).toContain('puny xn--bcher-kva');
    expect(out).toContain('dc 1');
    expect(out).toContain('ro number');
    expect(out.find((line) => line.startsWith('perf'))).toBe('perf function');
  });
});
