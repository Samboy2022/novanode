import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compileSource } from '../../../src/engine/source-pipeline';
import { IdbTransformStore, TransformCache } from '../../../src/engine/transform-cache';
import { deleteIdb } from '../../../src/persistence/idb';

const DB = 'nn-transform-test';

describe('S5.5 TransformCache (memory + IndexedDB)', () => {
  beforeEach(() => deleteIdb(DB));
  afterEach(() => deleteIdb(DB));

  const files = {
    '/project/main.ts': "import { a } from './a.ts';\nconst n: number = a * 2;\nconsole.log(n);",
    '/project/a.ts': 'export const a: number = 21;',
    '/project/c.js': 'module.exports = 1;',
  };

  /** One "process": fresh tier 1 over the shared IndexedDB tier 2. */
  async function run(version?: number, overrides: Record<string, { text?: string; mtime?: number }> = {}) {
    const cache = new TransformCache({ store: new IdbTransformStore(DB), version });
    const writes: Promise<void>[] = [];
    cache.onWrite = (p) => writes.push(p);
    await cache.prefetch('/project/main.ts');
    for (const [path, text] of Object.entries(files)) {
      const o = overrides[path] ?? {};
      compileSource(path, o.text ?? text, o.mtime ?? 1000, path.endsWith('.js') ? 'cjs' : 'esm', { cache });
    }
    writes.push(cache.saveManifest('/project/main.ts'));
    await Promise.all(writes);
    return cache.stats;
  }

  it('AC1: the second run of the same files performs zero transforms', async () => {
    expect((await run()).transforms).toBe(3);
    const second = await run();
    expect(second.transforms).toBe(0);
    expect(second.hits).toBe(3);
  });

  it('AC2: changing one file\'s content or mtime invalidates only that entry', async () => {
    await run();
    const changedA = { '/project/a.ts': { text: 'export const a: number = 1;' } };
    expect((await run(undefined, changedA)).transforms).toBe(1);
    expect((await run(undefined, { ...changedA, '/project/c.js': { mtime: 2000 } })).transforms).toBe(1);
  });

  it('AC3: bumping TRANSFORMER_VERSION invalidates all entries', async () => {
    await run(1);
    expect((await run(1)).transforms).toBe(0);
    expect((await run(2)).transforms).toBe(3);
  });

  it('tier 2 evicts least recently used entries beyond its byte budget', async () => {
    const store = new IdbTransformStore(DB, 1000);
    await store.put('old', 'x'.repeat(200));
    await new Promise((r) => setTimeout(r, 5));
    await store.put('mid', 'y'.repeat(200));
    await new Promise((r) => setTimeout(r, 5));
    await store.put('new', 'z'.repeat(200)); // 3 × 400 bytes > 1000 → evict down to 900
    expect(await store.getMany(['old', 'mid', 'new'])).toEqual([undefined, 'y'.repeat(200), 'z'.repeat(200)]);
  });
});
