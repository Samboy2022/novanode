/**
 * S6.6: unsupported built-ins name the API, unknown built-ins are unknown, `.node` is a native addon.
 */
import { afterEach, describe, expect, inject, it } from 'vitest';
import { bootKernel, lines, type BrowserKernel } from './kernel';

describe('S6.6 unsupported APIs', () => {
  const isolated = inject('isolated');
  const kernels: BrowserKernel[] = [];

  afterEach(() => {
    while (kernels.length > 0) kernels.pop()?.dispose();
  });

  it('AC1–AC3: cluster.fork, an unknown builtin, and a .node addon', async () => {
    const k = await bootKernel(isolated, 'test-s6-6');
    kernels.push(k);
    k.volume.apply({ op: 'write', path: '/project/sharp.node', data: new Uint8Array() });
    const code = [
      'try { require("cluster").fork(); } catch (e) { console.log(e.code, e.details && e.details.api); }',
      'try { require("node:nope"); } catch (e) { console.log(e.code); }',
      "try { require('/project/sharp.node'); } catch (e) { console.log(e.code); console.log(String(e.hint).includes('@jsquash')); }",
    ].join('\n');
    const out = lines((await k.run(code)).stdout);
    expect(out[0]).toBe('ERR_NOT_SUPPORTED_IN_BROWSER cluster.fork');
    expect(out[1]).toBe('ERR_UNKNOWN_BUILTIN_MODULE');
    expect(out[2]).toBe('ERR_NATIVE_ADDON');
    expect(out[3]).toBe('true');
  });
});
