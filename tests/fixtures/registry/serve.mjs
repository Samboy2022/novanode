// @ts-check
/**
 * Fixture npm registry (15 §2, P1.T3.5): serves captured packuments and tarballs over HTTP.
 *   GET /<escaped-name>            → packument JSON (tarball URLs rewritten to this server)
 *   GET /-/tarballs/<file>.tgz     → tarball bytes
 * Mimics the public registry's quirk (02 §1 #6): 404 responses carry **no** CORS headers
 * unless `cors404: true` (the behaviour of the NovaNode registry proxy, 06 §7).
 *
 *   node tests/fixtures/registry/serve.mjs [port]
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));

/**
 * @param {{ port?: number, cors404?: boolean }} [opts]
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
export function startFixtureRegistry(opts = {}) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const origin = `http://${req.headers.host}`;
    const cors = { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' };
    const notFound = () => {
      res.writeHead(404, { 'Content-Type': 'application/json', ...(opts.cors404 ? cors : {}) });
      res.end('{"error":"Not found"}');
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...cors, 'Access-Control-Allow-Headers': 'accept, if-none-match' });
      res.end();
      return;
    }
    if (url.pathname.startsWith('/-/tarballs/')) {
      const file = join(DIR, 'tarballs', decodeURIComponent(url.pathname.slice('/-/tarballs/'.length)));
      if (!file.startsWith(join(DIR, 'tarballs')) || !existsSync(file)) return notFound();
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', ...cors });
      res.end(readFileSync(file));
      return;
    }
    const name = decodeURIComponent(url.pathname.slice(1)).replace('/', '__');
    const file = join(DIR, 'packuments', `${name}.json`);
    if (!name || name.includes('..') || !existsSync(file)) return notFound();
    const packument = JSON.parse(readFileSync(file, 'utf8'));
    for (const v of Object.values(packument.versions)) {
      const meta = /** @type {any} */ (v);
      meta.dist.tarball = `${origin}/-/tarballs/${name}-${meta.version}.tgz`;
    }
    res.writeHead(200, { 'Content-Type': 'application/vnd.npm.install-v1+json', ...cors });
    res.end(JSON.stringify(packument));
  });
  return new Promise((resolve) => {
    server.listen(opts.port ?? 0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r(undefined))),
      });
    });
  });
}

const isMain = import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const { url } = await startFixtureRegistry({ port: Number(process.argv[2] ?? 4873) });
  process.stdout.write(`[novanode] fixture registry on ${url}\n`);
}
