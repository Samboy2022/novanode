// @ts-check
/**
 * Computes the build hash (`__NN_BUILD__`) shared by every artifact (S1.1 AC2, 06 §4).
 * Deterministic: SHA-256 over package version + every file under `src/` (sorted by path),
 * so the separate Vite processes that build the SDK and the IIFE artifacts agree without
 * passing state. `NN_BUILD` in the environment overrides it (CI release builds).
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** @param {string} dir @returns {string[]} */
function listFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * @param {string} [root] repository root (defaults to cwd)
 * @returns {string} 12 lowercase hex characters
 */
export function computeBuildHash(root = process.cwd()) {
  if (process.env.NN_BUILD) return process.env.NN_BUILD;
  const hash = createHash('sha256');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  hash.update(`version:${pkg.version}\n`);
  const src = join(root, 'src');
  const files = listFiles(src).sort();
  for (const file of files) {
    hash.update(relative(root, file).split(sep).join('/'));
    hash.update('\0');
    hash.update(readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}
