// @ts-check
/**
 * Build-time boundary guard (S1.1 AC4): the build fails if a file in `src/sdk` (or the SDK
 * entry points) imports from `src/engine`, `src/polyfills` or `src/shell` — those are
 * worker-only (05 §2 layer rule 5). ESLint (`boundaries/dependencies`) enforces the full
 * matrix at lint time; this plugin makes the most important rule unskippable in `npm run build`.
 */
import { realpathSync } from 'node:fs';
import { relative, sep } from 'node:path';

const WORKER_ONLY = ['src/engine/', 'src/polyfills/', 'src/shell/'];

/**
 * @param {string} root
 * @param {string} file absolute path
 */
function rel(root, file) {
  return relative(root, file).split(sep).join('/');
}

/**
 * Returns an error message if importing `resolved` from `importer` breaks the SDK rule.
 * @param {string} importerRel repo-relative importer path
 * @param {string} resolvedRel repo-relative resolved path
 * @returns {string | null}
 */
export function checkSdkBoundary(importerRel, resolvedRel) {
  const fromSdk =
    importerRel.startsWith('src/sdk/') || importerRel === 'src/index.ts' || importerRel === 'src/themes.ts';
  if (!fromSdk) return null;
  const hit = WORKER_ONLY.find((p) => resolvedRel.startsWith(p));
  if (!hit) return null;
  return `Boundary violation: ${importerRel} imports ${resolvedRel}. ` +
    `The SDK must not import worker-only code (${hit.slice(4, -1)}); see specs/05-ARCHITECTURE.md §2 rule 5.`;
}

/**
 * Vite/Rolldown plugin enforcing {@link checkSdkBoundary}.
 * @param {{ root?: string }} [opts]
 * @returns {import('vite').Plugin}
 */
export function boundaryGuard(opts = {}) {
  // Real path: module ids are real paths (e.g. macOS /var → /private/var).
  const root = realpathSync(opts.root ?? process.cwd());
  return {
    name: 'nn-boundary-guard',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || source.startsWith('\0')) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved || resolved.external) return resolved;
      const msg = checkSdkBoundary(rel(root, importer), rel(root, resolved.id.split('?')[0] ?? resolved.id));
      if (msg) this.error(msg);
      return resolved;
    },
  };
}
