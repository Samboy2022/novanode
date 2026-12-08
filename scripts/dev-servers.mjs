// @ts-check
/**
 * `npm run dev` (06 §5, S1.2): two HTTPS Vite dev servers with isolation headers.
 *   host    https://host.localtest.me:5443      → examples/ide-shell + dist/public/host (__worker__.js)
 *   preview https://preview.localtest.me:5444   → dist/public/preview (relay + SW)
 *           https://{id}-{port}.preview.localtest.me:5444 (subdomain mode) reaches the same server
 * Artifacts are rebuilt on change (`build-artifacts.mjs --watch`).
 *
 * `*.localtest.me` resolves to 127.0.0.1 and/or ::1 depending on the resolver, so each server
 * listens on 127.0.0.1 and a TLS pass-through forwarder listens on [::1] for the same port.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createConnection, createServer as createTcpServer } from 'node:net';
import { join } from 'node:path';
import { createServer } from 'vite';
import { buildArtifacts } from './build-artifacts.mjs';
import { computeBuildHash } from './build-hash.mjs';
import { CERT_FILE, KEY_FILE, ensureCerts } from './certs.mjs';
import { nnIsolation } from './nn-isolation.mjs';

const root = process.cwd();
export const HOST_PORT = Number(process.env.NN_HOST_PORT ?? 5443);
export const PREVIEW_PORT = Number(process.env.NN_PREVIEW_PORT ?? 5444);
export const HOST_ORIGIN = `https://host.localtest.me:${HOST_PORT}`;
export const PREVIEW_ORIGIN = `https://preview.localtest.me:${PREVIEW_PORT}`;

/**
 * Forwards [::1]:port → 127.0.0.1:port at the TCP level (TLS untouched).
 * @param {number} port
 */
function forwardIpv6(port) {
  const server = createTcpServer((client) => {
    const upstream = createConnection({ host: '127.0.0.1', port });
    client.pipe(upstream).pipe(client);
    const close = () => { client.destroy(); upstream.destroy(); };
    client.on('error', close);
    upstream.on('error', close);
  });
  server.on('error', (err) => process.stderr.write(`[novanode] IPv6 forwarder on ${port} disabled: ${err.message}\n`));
  server.listen(port, '::1');
  return server;
}

async function main() {
  ensureCerts();
  const https = { cert: readFileSync(CERT_FILE), key: readFileSync(KEY_FILE) };
  await buildArtifacts();

  const host = await createServer({
    configFile: false,
    root: join(root, 'examples/ide-shell'),
    publicDir: join(root, 'dist/public/host'),
    define: {
      __NN_BUILD__: JSON.stringify(computeBuildHash(root)),
      __NN_PREVIEW_ORIGIN__: JSON.stringify(PREVIEW_ORIGIN),
    },
    plugins: [nnIsolation('host')],
    server: {
      https, host: '127.0.0.1', port: HOST_PORT, strictPort: true,
      allowedHosts: ['host.localtest.me'],
      fs: { allow: [root] },
    },
  });
  const preview = await createServer({
    configFile: false,
    root: join(root, 'examples/preview-origin'),
    publicDir: join(root, 'dist/public/preview'),
    appType: 'custom',
    plugins: [nnIsolation('preview', { allowOrigins: [HOST_ORIGIN] })],
    server: {
      https, host: '127.0.0.1', port: PREVIEW_PORT, strictPort: true,
      allowedHosts: ['preview.localtest.me', '.preview.localtest.me'],
      hmr: false,
    },
  });
  await host.listen();
  await preview.listen();
  const forwarders = [forwardIpv6(HOST_PORT), forwardIpv6(PREVIEW_PORT)];

  const watcher = spawn(process.execPath, [join(root, 'scripts/build-artifacts.mjs'), '--watch'], { stdio: 'inherit' });

  process.stdout.write(`\n  ➜  Host:    ${HOST_ORIGIN}/\n  ➜  Preview: ${PREVIEW_ORIGIN}/__nn_relay__.html\n\n`);

  const shutdown = async () => {
    watcher.kill();
    for (const f of forwarders) f.close();
    await Promise.allSettled([host.close(), preview.close()]);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`[novanode] dev servers failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
