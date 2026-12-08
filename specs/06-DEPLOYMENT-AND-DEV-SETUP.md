# 06 — Deployment & Development Setup

---

## 1. Requirements

| Tool | Version | Why |
|---|---|---|
| Node.js (for building NovaNode itself) | 22 LTS or 24 LTS | build, tests |
| npm | 10+ | package manager for the repo |
| Git + Git LFS | latest | fixtures (tarballs, wasm) in LFS |
| mkcert | latest | local HTTPS for two origins |
| Playwright browsers | `npx playwright install --with-deps` | browser + E2E tests |
| Browsers for manual testing | Chrome/Edge latest, Firefox latest, Safari 17+ | |

## 2. Repository bootstrap

```bash
git clone git@github.com:Samboy2022/novanode.git && cd novanode
npm ci
npx playwright install --with-deps
mkcert -install
mkcert -cert-file .certs/dev.pem -key-file .certs/dev-key.pem \
  host.localtest.me preview.localtest.me "*.preview.localtest.me"
npm run dev            # starts host (5443) + preview (5444) dev servers with correct headers
```
`*.localtest.me` resolves to 127.0.0.1 publicly, so no `/etc/hosts` edits are needed.

## 3. package.json (library)

```jsonc
{
  "name": "novanode",
  "version": "0.1.0",
  "type": "module",
  "exports": {
    ".":        { "types": "./dist/index.d.ts", "import": "./dist/index.mjs" },
    "./themes": { "types": "./dist/themes.d.ts", "import": "./dist/themes.mjs" },
    "./host/__worker__.js":       "./dist/public/host/__worker__.js",
    "./preview/__runtime_sw__.js": "./dist/public/preview/__runtime_sw__.js",
    "./preview/__nn_relay__.html": "./dist/public/preview/__nn_relay__.html"
  },
  "files": ["dist"],
  "sideEffects": false,
  "scripts": {
    "dev": "node scripts/dev-servers.mjs",
    "build": "vite build -c vite.lib.config.ts && node scripts/build-artifacts.mjs && tsc -p tsconfig.types.json",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "lint": "eslint .",
    "test": "vitest run --project unit",
    "test:browser": "vitest run --project browser",
    "test:e2e": "playwright test",
    "test:compat": "node tests/compat/run.mjs",
    "gen:guards": "tsx scripts/gen-guards.ts",
    "size": "size-limit",
    "release": "changeset publish"
  },
  "dependencies": {
    "acorn": "^8", "acorn-jsx": "^5", "acorn-walk": "^8",
    "resolve.exports": "^2", "pako": "^2", "brotli": "^1",
    "@noble/hashes": "^1", "@noble/ciphers": "^1", "@noble/curves": "^1",
    "fflate": "^0.8", "semver": "^7"
  },
  "peerDependencies": { "@xterm/xterm": "^5", "@xterm/addon-fit": "^0.10" },
  "devDependencies": {
    "typescript": "^5", "vite": "^8", "vitest": "^4", "@vitest/browser": "^4", "playwright": "^1",
    "eslint": "^9", "eslint-plugin-boundaries": "^5", "tsx": "^4", "size-limit": "^11", "@changesets/cli": "^2"
  }
}
```
> Pin exact versions in the lockfile at kickoff and record them in `docs/VERSIONS.md`. WASM tools (`esbuild-wasm`, `@rollup/browser`, `lightningcss-wasm`, Tailwind Oxide WASI, Rolldown WASI) are **not** dependencies of the library: they are installed into each guest project by the in-browser npm (12 §9).

## 4. Build outputs (`vite.lib.config.ts` + `scripts/build-artifacts.mjs`)

| Output | Entry | Format | Notes |
|---|---|---|---|
| `dist/index.mjs` | `src/index.ts` | ESM | SDK; tree-shakeable; no top-level side effects |
| `dist/public/host/__worker__.js` | `src/threading/worker-entry.ts` | IIFE, single file | all polyfills bundled into one file (classic workers can't use code-split chunks reliably). Heavy tools are not in this file: esbuild-wasm, Rollup, Oxide etc. load from the guest project's `node_modules` at runtime |
| `dist/public/preview/__runtime_sw__.js` | `src/network/service-worker.ts` | IIFE | contains bridge script as string |
| `dist/public/preview/__nn_relay__.html` | `src/network/relay.ts` | HTML with inline script | build bakes in `ALLOWED_HOST_ORIGINS` from env `NN_ALLOWED_HOST_ORIGINS` |

Build hash (`__NN_BUILD__`) is injected into all three so the kernel can detect mismatched artifacts and reload the SW.

## 5. Local dev servers (`scripts/dev-servers.mjs`)
Two Vite dev servers (HTTPS, mkcert certs):

| Server | URL | Headers |
|---|---|---|
| Host (examples/ide-shell) | `https://host.localtest.me:5443` | `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: credentialless`, `Cross-Origin-Resource-Policy: same-origin` |
| Preview | `https://preview.localtest.me:5444` (path mode) and `https://*.preview.localtest.me:5444` (subdomain mode) | `Cross-Origin-Embedder-Policy: credentialless`, `Cross-Origin-Resource-Policy: cross-origin`, `Cache-Control: no-cache` on SW/relay |

Vite plugin snippet for headers:
```ts
const isolation = (): Plugin => ({
  name: 'nn-isolation',
  configureServer(s) { s.middlewares.use((_, res, next) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
    next();
  }); },
});
```

## 6. Production hosting

You need **two** deployments: the **host app** (your IDE, which bundles the SDK and serves `__worker__.js`) and the **preview origin** (static: relay + SW only).

### 6.1 Header configs per platform

**Vercel (`vercel.json`)**
```json
{ "headers": [
  { "source": "/(.*)", "headers": [
    { "key": "Cross-Origin-Opener-Policy", "value": "same-origin" },
    { "key": "Cross-Origin-Embedder-Policy", "value": "credentialless" } ] },
  { "source": "/__worker__.js", "headers": [
    { "key": "Cross-Origin-Resource-Policy", "value": "same-origin" },
    { "key": "Content-Security-Policy", "value": "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:; connect-src *" } ] }
] }
```

**Netlify / Cloudflare Pages (`_headers`)**
```
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: credentialless
/__worker__.js
  Cross-Origin-Resource-Policy: same-origin
  Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:; connect-src *
```
Preview origin `_headers`:
```
/*
  Cross-Origin-Embedder-Policy: credentialless
  Cross-Origin-Resource-Policy: cross-origin
/__runtime_sw__.js
  Cache-Control: no-cache
  Service-Worker-Allowed: /
/__nn_relay__.html
  Cache-Control: no-cache
```

**nginx**
```nginx
server {
  server_name app.example.com;
  add_header Cross-Origin-Opener-Policy "same-origin" always;
  add_header Cross-Origin-Embedder-Policy "credentialless" always;
  location = /__worker__.js {
    add_header Cross-Origin-Resource-Policy "same-origin" always;
    add_header Cross-Origin-Embedder-Policy "credentialless" always;
    add_header Content-Security-Policy "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:; connect-src *" always;
    types { application/javascript js; }
  }
}
server {
  server_name preview.example.com *.preview.example.com;
  root /var/www/novanode-preview;
  add_header Cross-Origin-Embedder-Policy "credentialless" always;
  add_header Cross-Origin-Resource-Policy "cross-origin" always;
  location ~ ^/(__runtime_sw__\.js|__nn_relay__\.html)$ { add_header Cache-Control "no-cache" always; }
  location / { try_files $uri /__nn_relay__.html; }   # unknown paths only reached before SW controls the page
}
```

**Laravel host app (middleware)**
```php
// app/Http/Middleware/CrossOriginIsolation.php
public function handle($request, Closure $next) {
    $response = $next($request);
    $response->headers->set('Cross-Origin-Opener-Policy', 'same-origin');
    $response->headers->set('Cross-Origin-Embedder-Policy', 'credentialless');
    return $response;
}
```
Serve `__worker__.js` from `public/` with the extra headers via the web server (Apache `.htaccess` `<Files "__worker__.js"> Header set ... </Files>`).

### 6.2 Subdomain mode DNS/TLS
- DNS: `*.preview.example.com CNAME <static host>`.
- TLS: wildcard certificate (Let's Encrypt DNS-01, or Cloudflare proxied).
- Platform must support wildcard custom domains (Cloudflare Pages + Workers route, Netlify, Vercel Pro/Enterprise, or your own nginx).

### 6.3 Self-hosting third-party assets
Fonts, icons and any CDN scripts used by the host app must be self-hosted or served with CORS/CORP, because COEP will block them otherwise (`credentialless` relaxes this for no-cors requests without cookies; still verify).

## 7. Registry proxy (optional, recommended for Nigeria/Africa users)

**Purpose:** fix 404 CORS gap, cache metadata/tarballs near users (Cloudflare has PoPs in Lagos), and allow offline-ish team installs.

Cloudflare Worker (`examples/registry-proxy/worker.ts`):
```ts
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return cors(new Response(null, { status: 204 }));
    if (req.method !== 'GET' && req.method !== 'HEAD') return cors(new Response('Method not allowed', { status: 405 }));
    const upstream = 'https://registry.npmjs.org' + url.pathname + url.search;
    const cache = caches.default;
    const key = new Request(upstream, { headers: { accept: req.headers.get('accept') ?? '' } });
    let res = await cache.match(key);
    if (!res) {
      res = await fetch(upstream, { headers: { accept: req.headers.get('accept') ?? 'application/json' } });
      const ttl = url.pathname.endsWith('.tgz') ? 31536000 : 600;   // tarballs immutable
      res = new Response(res.body, res);
      res.headers.set('Cache-Control', `public, max-age=${ttl}`);
      if (res.ok) ctx.waitUntil(cache.put(key, res.clone()));
    }
    return cors(res);   // also for 404s
  },
};
function cors(r: Response) {
  const h = new Headers(r.headers);
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Allow-Headers', 'accept, if-none-match');
  h.set('Cross-Origin-Resource-Policy', 'cross-origin');
  return new Response(r.body, { status: r.status, headers: h });
}
```
Tarball URLs inside metadata point at `registry.npmjs.org`; the RegistryClient rewrites the tarball host to `registryUrl` when a proxy is configured. Rate-limit per IP (Cloudflare rules) to avoid becoming an open mirror for abuse.

## 8. Environment / boot configuration

| Option | Default | Notes |
|---|---|---|
| `workerUrl` | `/__worker__.js` | host origin |
| `previewOrigin` | — (required in prod) | `https://preview.example.com` or `https://{id}-{port}.preview.example.com` pattern |
| `previewMode` | `'path'` | `'path' \| 'subdomain'` |
| `registryUrl` | `https://registry.npmjs.org` | proxy URL in prod |
| `wasmCdnUrl` | `https://cdn.jsdelivr.net/npm` | fallback only |
| `memoryBudgetMb` | 512 | max 2048 |
| `sharedVfsMb` | 128 | 64–256 |
| `poolSize` | 2 | 0–4 |
| `allowInstallScripts` | `[]` | package names |
| `egressProxy` | — | off |
| `logLevel` | `'warn'` | |

## 9. CI/CD (GitHub Actions)

```yaml
name: ci
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { lfs: true }
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci
      - run: npx playwright install --with-deps chromium firefox webkit
      - run: npm run lint && npm run typecheck
      - run: npm run gen:guards && git diff --exit-code src/shared/protocol.guards.ts
      - run: npm test
      - run: npm run test:browser
      - run: npm run build && npm run size
      - run: npm run test:e2e
        if: github.ref == 'refs/heads/main'
      - run: npm run test:compat
        if: github.ref == 'refs/heads/main'
  release:
    needs: test
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, registry-url: https://registry.npmjs.org }
      - run: npm ci && npm run build
      - uses: changesets/action@v1
        with: { publish: npm run release }
        env: { NPM_TOKEN: '${{ secrets.NPM_TOKEN }}', GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}' }
```
Preview-origin static files are deployed by a separate job (`wrangler pages deploy dist/public/preview`) after release.

## 10. Versioning & release
- SemVer. Breaking protocol changes bump the **minor** before 1.0 and **major** after; artifacts carry `__NN_BUILD__` and the SDK refuses to talk to a worker/SW with a different protocol version (`ERR_ARTIFACT_MISMATCH` → reload).
- Changesets for changelog. Release candidates published under `next` dist-tag.

## 11. Go-live checklist
- [ ] `curl -I` shows correct headers on host page, `__worker__.js`, relay, SW (§6).
- [ ] `self.crossOriginIsolated === true` on host page in Chrome and Firefox.
- [ ] Preview loads in path mode and subdomain mode; SPA deep link works in subdomain mode.
- [ ] Registry proxy returns CORS on 404 (`curl -I https://npm-proxy.example.com/this-does-not-exist-xyz`).
- [ ] Security checklist 16 §6 complete.
- [ ] Performance targets measured on the reference Android device.
- [ ] Error docs pages exist for every code in 03 §1.3.

## 12. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Runtime boots in degraded mode on Chrome | COOP/COEP missing on the HTML document (not just JS files) | Check response headers of the page itself; check redirects strip headers. |
| Images/fonts from CDN vanish | COEP blocks them | Use `credentialless`, self-host, or add `crossorigin` + CORS. |
| Preview shows "Preview disconnected" | SW restarted and relay is gone | Ensure the relay iframe stays mounted; check `need-port` logs. |
| `ERR_ARTIFACT_MISMATCH` after deploy | Old SW / worker cached | SW and worker served `no-cache`; bump build hash. |
| npm install stalls at "fetching" | Registry 404 without CORS, or corporate proxy | Use registry proxy; check package name. |
| Tailwind classes missing in new files | CSS entry not re-touched / Oxide threads unavailable | Check degraded mode; verify business rule 02 §7.6. |
| Tab crashes on mobile during build | Memory | Stop dev server first (publish does this), raise budget carefully, close other tabs. |
| `Atomics.wait cannot be called in this context` | Code path ran on main thread | Only workers may block; move the call to a worker. |
