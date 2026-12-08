// @ts-check
/**
 * Node reference runner (15 §3, P1.T3.8). Runs every `scripts/node-reference/*.gen.mjs` in real
 * Node 22. Each generator exports `default`-free `generate(): unknown` and writes nothing itself.
 * The runner stores the result as `tests/fixtures/node-reference/<name>.json`, which unit and
 * browser tests import as their expected values.
 *
 * The JSON is committed. CI's `node-reference` job regenerates it and fails on any diff, so the
 * expectations always match what real Node does. Generated files are also uploaded as an artifact.
 */
import { readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const genDir = join(root, 'scripts/node-reference');
const outDir = join(root, 'tests/fixtures/node-reference');

mkdirSync(outDir, { recursive: true });
const generators = readdirSync(genDir).filter((f) => f.endsWith('.gen.mjs')).sort();
for (const file of generators) {
  const mod = await import(pathToFileURL(join(genDir, file)).href);
  if (typeof mod.generate !== 'function') throw new Error(`${file} must export generate()`);
  const name = file.replace(/\.gen\.mjs$/, '');
  const data = { node: `v${process.versions.node.split('.')[0]}`, generator: file, cases: await mod.generate() };
  writeFileSync(join(outDir, `${name}.json`), JSON.stringify(data, null, 2) + '\n');
  process.stdout.write(`[node-reference] ${name}.json\n`);
}
if (generators.length === 0) process.stdout.write('[node-reference] no generators yet\n');
