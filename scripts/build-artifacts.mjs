// @ts-check
/**
 * Builds the three static runtime artifacts as single-file IIFEs (06 §4, S1.1):
 *   src/threading/worker-entry.ts → dist/public/host/__worker__.js
 *   src/network/service-worker.ts → dist/public/preview/__runtime_sw__.js
 *   src/network/relay.ts          → dist/public/preview/__nn_relay__.html (inline script)
 * Every artifact carries the same `__NN_BUILD__` hash (define + banner). `dist/build.json`
 * records the hash and file list for tests and the dev servers.
 *
 * Flags: `--watch` rebuilds on changes under `src/` (used by `npm run dev`).
 */
import { mkdirSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { build } from 'vite';
import { boundaryGuard } from './boundary-plugin.mjs';
import { computeBuildHash } from './build-hash.mjs';

const root = process.cwd();
const DEFAULT_HOST_ORIGINS = ['https://host.localtest.me:5443'];

/** @returns {string[]} */
function allowedHostOrigins() {
  const raw = process.env.NN_ALLOWED_HOST_ORIGINS;
  if (!raw) return DEFAULT_HOST_ORIGINS;
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Bundles one entry to an IIFE string (not written to disk).
 * @param {string} entry
 * @param {string} buildHash
 * @returns {Promise<string>}
 */
async function bundleIife(entry, buildHash) {
  const result = await build({
    configFile: false,
    root,
    logLevel: 'warn',
    define: {
      __NN_BUILD__: JSON.stringify(buildHash),
      __NN_ALLOWED_HOST_ORIGINS__: JSON.stringify(allowedHostOrigins()),
    },
    plugins: [boundaryGuard({ root })],
    build: {
      write: false,
      target: 'es2022',
      minify: true,
      sourcemap: false,
      emptyOutDir: false,
      lib: { entry: join(root, entry), name: 'NovaNodeArtifact', formats: ['iife'], fileName: () => 'out.js' },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  for (const out of outputs) {
    if (!('output' in out)) continue;
    const chunk = out.output.find((o) => o.type === 'chunk');
    // Banner added here, not via output.banner: Rolldown drops banners on empty chunks,
    // and every artifact must carry the hash (S1.1 AC2).
    if (chunk && chunk.type === 'chunk') return `/*! novanode build ${buildHash} */\n${chunk.code}`;
  }
  throw new Error(`No output chunk produced for ${entry}`);
}

/**
 * @param {string} file
 * @param {string} content
 */
function writeOut(file, content) {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/**
 * Wraps the relay script in its HTML page. `</script` inside the code is escaped.
 * @param {string} code
 * @param {string} buildHash
 */
function relayHtml(code, buildHash) {
  const safe = code.replace(/<\/script/gi, '<\\/script');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta name="nn-build" content="${buildHash}">`,
    '<title>NovaNode relay</title>',
    '</head>',
    '<body>',
    `<script>${safe}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** Runs one full artifact build. */
export async function buildArtifacts() {
  const buildHash = computeBuildHash(root);
  const files = {
    worker: 'dist/public/host/__worker__.js',
    serviceWorker: 'dist/public/preview/__runtime_sw__.js',
    relay: 'dist/public/preview/__nn_relay__.html',
  };
  const [worker, sw, relay] = await Promise.all([
    bundleIife('src/threading/worker-entry.ts', buildHash),
    bundleIife('src/network/service-worker.ts', buildHash),
    bundleIife('src/network/relay.ts', buildHash),
  ]);
  writeOut(files.worker, worker);
  writeOut(files.serviceWorker, sw);
  writeOut(files.relay, relayHtml(relay, buildHash));
  writeOut('dist/build.json', JSON.stringify({ build: buildHash, sdk: 'dist/index.mjs', ...files }, null, 2) + '\n');
  return buildHash;
}

const isMain = import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const hash = await buildArtifacts();
  process.stdout.write(`[novanode] artifacts built (build ${hash})\n`);
  if (process.argv.includes('--watch')) {
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    watch(join(root, 'src'), { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        buildArtifacts().then(
          (h) => process.stdout.write(`[novanode] artifacts rebuilt (build ${h})\n`),
          (err) => process.stderr.write(`[novanode] artifact build failed: ${String(err)}\n`),
        );
      }, 100);
    });
  }
}
