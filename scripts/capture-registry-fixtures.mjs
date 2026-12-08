// @ts-check
/**
 * Captures npm registry fixtures once (15 §2, P1.T3.5) so unit/integration tests never hit the network.
 *
 *   node scripts/capture-registry-fixtures.mjs is-number@7.0.0 react@19.3.1 …
 *
 * For each `name@version` it stores, under tests/fixtures/registry/ (Git LFS):
 *   packuments/<escaped-name>.json   abbreviated packument (install-v1), trimmed to captured versions
 *   tarballs/<escaped-name>-<version>.tgz
 * Tarball integrity is verified against `dist.integrity` before saving.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const REGISTRY = 'https://registry.npmjs.org';
const ACCEPT = 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8';
export const FIXTURE_DIR = join(process.cwd(), 'tests/fixtures/registry');

/** `@scope/pkg` → `@scope%2fpkg` (12 §2). @param {string} name */
export const escapeName = (name) => name.replace('/', '%2f');
/** File-system-safe name. @param {string} name */
export const fileName = (name) => name.replace('/', '__');

/** @param {string} spec */
function parseSpec(spec) {
  const at = spec.lastIndexOf('@');
  if (at <= 0) throw new Error(`Expected name@version, got "${spec}"`);
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

/** @param {Uint8Array} bytes @param {string} integrity */
function verifyIntegrity(bytes, integrity) {
  const [algo, expected] = integrity.split('-', 2);
  if (!algo || !expected) throw new Error(`Bad integrity ${integrity}`);
  const actual = createHash(algo).update(bytes).digest('base64');
  if (actual !== expected) throw new Error(`Integrity mismatch (${algo})`);
}

/** @param {string[]} specs */
export async function capture(specs) {
  mkdirSync(join(FIXTURE_DIR, 'packuments'), { recursive: true });
  mkdirSync(join(FIXTURE_DIR, 'tarballs'), { recursive: true });
  for (const spec of specs) {
    const { name, version } = parseSpec(spec);
    const res = await fetch(`${REGISTRY}/${escapeName(name)}`, { headers: { accept: ACCEPT } });
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const full = /** @type {any} */ (await res.json());
    const meta = full.versions?.[version];
    if (!meta) throw new Error(`${name}@${version} not found`);

    const tgz = new Uint8Array(await (await fetch(meta.dist.tarball)).arrayBuffer());
    verifyIntegrity(tgz, meta.dist.integrity);
    writeFileSync(join(FIXTURE_DIR, 'tarballs', `${fileName(name)}-${version}.tgz`), tgz);

    const file = join(FIXTURE_DIR, 'packuments', `${fileName(name)}.json`);
    const existing = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    const packument = existing ?? { name: full.name, 'dist-tags': {}, modified: full.modified, versions: {} };
    packument.versions[version] = meta;
    packument['dist-tags'].latest = Object.keys(packument.versions).sort().at(-1);
    writeFileSync(file, JSON.stringify(packument, null, 2) + '\n');
    process.stdout.write(`captured ${name}@${version} (${tgz.byteLength} bytes)\n`);
  }
}

const isMain = import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const specs = process.argv.slice(2);
  if (specs.length === 0) {
    process.stderr.write('usage: node scripts/capture-registry-fixtures.mjs <name@version>…\n');
    process.exit(2);
  }
  await capture(specs);
}
