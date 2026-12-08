# 11 — Networking, Virtual Ports & the Service Worker (Technical Spec)

Covers: `PortRegistry`, `RequestProxy`, `WebSocketBridge`, the preview relay, the Runtime Service Worker
(`__runtime_sw__.js`), preview routing modes, the preview bridge script, and egress.
Files: `src/network/*`, `examples/registry-proxy` (not related), host header config in 06.

---

## 1. The problem

A guest calls `server.listen(5173)`. Nothing actually listens. We need a URL that an `<iframe>` can load so that every
request (HTML, JS modules, CSS, images, HMR WebSocket) reaches the guest's `http.Server` running in a worker, and
streams the answer back. The browser primitive that can answer arbitrary requests for a URL is a **Service Worker**.

## 2. Origins (security-critical)

| Origin | Serves | Why |
|---|---|---|
| **Host origin** `https://app.example.com` | IDE, SDK, `__worker__.js` | Trusted. Holds the user's session. |
| **Preview origin** `https://preview.example.com` (path mode) or `https://*.preview.example.com` (subdomain mode) | `__nn_relay__.html`, `__runtime_sw__.js`, and all virtual URLs | Untrusted guest HTML/JS runs here. It must never share an origin with the host, or a malicious npm package could read the host's cookies/localStorage and call its APIs. |

`previewOrigin` equal to the host origin is allowed **only** when `boot({ unsafeSameOriginPreview: true })` (local demos); a console warning is printed.

## 3. Components

```mermaid
flowchart LR
  subgraph HostTab["Host tab (app.example.com)"]
    K["Kernel: PortRegistry · RequestProxy · WebSocketBridge"]
    RF["hidden relay iframe → preview origin /__nn_relay__.html"]
    PF["preview iframe → preview origin /__virtual__/…"]
  end
  subgraph PrevOrigin["Preview origin"]
    SW["Runtime SW (scope /)"]
  end
  K <-- "MessageChannel port (transferred via relay)" --> SW
  RF -- registers SW, hands port --> SW
  PF -- fetch / WebSocket --> SW
```

### 3.1 Handshake (per tab)
1. Kernel creates the hidden **relay iframe** `previewOrigin/__nn_relay__.html?v={buildHash}`.
2. Relay page registers `/__runtime_sw__.js` (scope `/`), awaits `navigator.serviceWorker.ready`, then posts `relay-ready` to `window.parent` (target origin = host origin, passed in the URL hash and checked against an allow-list baked into the relay at build time).
3. Kernel creates `MessageChannel`; transfers `port2` to the relay: `{ type: 'attach', instanceId, hostOrigin, port }`.
4. Relay forwards to the SW controller: `{ type: 'register-instance', instanceId, port }` (transfer).
5. SW stores `instancePorts.set(instanceId, port)` and replies `registered`.
6. Relay pings the SW every 20 s (`keepalive`) so the SW is less likely to be stopped while the tab is open.

### 3.2 SW restart recovery
Browsers stop idle Service Workers, which **erases in-memory `instancePorts`**. On a fetch for an unknown
`instanceId`, the SW: finds relay clients via `clients.matchAll({ type: 'window', includeUncontrolled: true })`,
posts `need-port { instanceId }`, waits ≤ 3 s for a fresh `register-instance`, then continues; else returns
`503` with a small HTML page "Preview disconnected — reload preview". The kernel re-creates the channel when the relay asks.

### 3.3 Message names (canonical, typed in `src/shared/protocol.ts`)
| Channel | Messages |
|---|---|
| relay → host | `relay-ready {build}`, `need-port {instanceId}` (forwarded from the SW, §3.2) |
| host → relay | `attach {instanceId, hostOrigin, port}` |
| relay → SW | `register-instance {instanceId, port}`, `keepalive` |
| SW → relay | `registered {instanceId, build}`, `need-port {instanceId}` |
| SW → kernel | `proxy-request`, `pause {reqId, paused}` (backpressure, §5.2) |
| kernel → SW | `proxy-response-head`, `proxy-response-chunk`, `proxy-response-end` |
| preview bridge → host | `preview-console`, `preview-error`, `preview-navigate`, `preview-select` (P2), `pong {nonce}`; all carry `source: 'novanode-preview'` |
| host → preview bridge | `ping {nonce}` |

## 4. Routing modes

### 4.1 Subdomain mode (recommended for production)
URL: `https://{instanceId}-{port}.preview.example.com/{path}`. Each `{instanceId}-{port}` host is its own origin.
- Guest apps see a normal root URL: SPA routers, `location.pathname`, absolute `/assets/x.png` all just work.
- Each preview origin needs its relay + SW registration → the kernel creates one relay iframe **per open preview origin** (usually one).
- Requires wildcard DNS + wildcard TLS cert + headers on the static host (06 §6).

### 4.2 Path mode (default for development and simple hosting)
URL: `https://preview.example.com/__virtual__/{instanceId}/{port}/{path}`.
- SW strips the prefix and forwards `/{path}`.
- **Client tracking:** when a navigation request for `/__virtual__/{id}/{port}/…` is served, the SW records `resultingClientId → {id, port}`. Later sub-requests from that client with root-relative URLs (`/@vite/client`, `/src/main.tsx`, `/assets/logo.png`) are routed using `event.clientId`. Workers/iframes created by the guest inherit via `event.clientId` of their creator or `request.referrer` prefix.
- **Path claims (LRU, 512 entries):** first-segment claims like `/@vite`, `/node_modules`, `/src` per `{id, port}` as a fallback when `clientId` is empty (some browsers on module workers).
- The preview bridge calls `history.replaceState(null, '', strippedPath)` after load so routers see `/about`, not `/__virtual__/…/about`; the SW maps a later reload of `/about` from that tab by the `preview-session` query parameter the bridge keeps in `sessionStorage` and appends on `beforeunload` (limitation documented: opening `/about` in a new browser tab without the session parameter shows a "Preview session expired" page).

### 4.3 Host protection
The SW lives on the preview origin, so host routes are never in its scope. On the preview origin itself the SW
**only** handles: `/__virtual__/**`, client-tracked requests, and (subdomain mode) everything. It never handles
`/__nn_relay__.html` or `/__runtime_sw__.js` (always network). A guest Vite on port 5173 can never hijack the host IDE's
own Vite HMR because they are on different origins.

## 5. Request flow

### 5.1 SW fetch handler (pseudo)
```ts
self.addEventListener('fetch', (event) => {
  const target = route(event);            // {instanceId, port, path} | null
  if (!target) return;                    // let the network handle it
  event.respondWith(proxy(event.request, target));
});

async function proxy(req: Request, t: Target): Promise<Response> {
  const port = await getInstancePort(t.instanceId);        // with restart recovery
  const reqId = crypto.randomUUID();
  const body = req.body && !['GET', 'HEAD'].includes(req.method) ? await req.arrayBuffer() : undefined; // ≤ 50 MiB
  port.postMessage({ type: 'proxy-request', reqId, port: t.port, method: req.method, url: t.path,
                     headers: [...req.headers], body }, body ? [body] : []);
  const head = await waitFor(reqId, 'proxy-response-head', 30_000);   // 504 on timeout
  const stream = new ReadableStream({ start(c) { onChunks(reqId, c); } }); // chunk/end/error frames
  const headers = new Headers(head.headers);
  addIsolationHeaders(headers);           // COEP credentialless + CORP cross-origin (see 5.3)
  if (isHtml(headers)) return injectBridge(stream, headers, head.status);
  return new Response(stream, { status: head.status, statusText: head.statusText, headers });
}
```

### 5.2 Kernel `RequestProxy`
- Looks up `PortRegistry.owner(port)`; none → responds `502` with HTML "Nothing is listening on port {port}".
- Forwards `http-request` to the owning worker; maps worker `http-response-*` frames back to the SW port as `proxy-response-*`.
- Timeouts: head within 30 s; idle stream 5 min (dev servers keep some requests open).
- Backpressure: SW → kernel uses `ReadableStream` with `highWaterMark` 1 MiB; kernel pauses forwarding chunks when the SW signals `pause`.
- Concurrency limit: 64 in-flight requests per port; excess queued.

### 5.3 Headers the SW must set
Because the host page is cross-origin isolated (COEP), every iframe document it embeds must itself opt in.
For **every** response the SW synthesises: `Cross-Origin-Embedder-Policy: credentialless`,
`Cross-Origin-Resource-Policy: cross-origin`, `Cross-Origin-Opener-Policy: same-origin` (documents only).
It also strips `Content-Encoding`/`Content-Length` when the body was transformed (HTML injection).

### 5.4 HTML injection (preview bridge)
For `content-type: text/html`, the SW stream-transforms the body and inserts
`<script src="/__nn_bridge__.js?v={hash}"></script>` immediately before `</head>` (or after `<html>`/at start if no head).
`/__nn_bridge__.js` is served by the SW from an embedded string. The bridge:
- forwards `console.*`, `error`, `unhandledrejection` to `window.parent` (`{ source: 'novanode-preview', … }`, target origin = host origin);
- reports URL changes (`popstate`, `pushState` patch) for the IDE's URL bar;
- answers `ping` for health checks; optional inspector mode (FR-12.4);
- never reads cookies or storage on behalf of the host.

## 6. WebSockets (Vite HMR and `ws`)

Service Workers **cannot intercept WebSocket connections**. So:
1. The preview bridge patches `window.WebSocket` **before** guest scripts run (it is the first script in `<head>`).
2. A `new WebSocket(url)` whose host is the preview origin (or `localhost:<port>`) becomes a `VirtualWebSocket` that talks to the host via `window.parent.postMessage` over a dedicated `MessageChannel` (created on first use, port transferred to the host).
3. Kernel `WebSocketBridge` maps it to `ws-open` on the owning worker. The worker's `http.Server` emits `upgrade`; `ws.WebSocketServer.handleUpgrade` completes over a fake socket; frames flow as `ws-message` (text or binary).
4. Close codes and reasons propagate both ways; ping/pong are handled locally.
5. URLs to other hosts use the real browser `WebSocket`.

Vite specifics: Vite's client computes the HMR URL from `location`/config; with subdomain mode it is the same host → intercepted. In path mode the bridge rewrites `/__virtual__/…` prefixes. Set `server.hmr.clientPort` is not required.

## 7. PortRegistry

```ts
class PortRegistry {
  claim(pid: number, port: number, kind: 'http' | 'ws' | 'net'): number; // 0 ⇒ first free ≥ 3000; EADDRINUSE if taken
  release(pid: number, port: number): void;
  releaseAll(pid: number): void;            // on process exit
  owner(port: number): number | undefined;
  list(): Array<{ port: number; pid: number; kind: string; url: string }>;
}
```
Emits `server-ready { port, pid, url }` and `server-close { port }`. `url` is built by `runtime.previewUrl(port)`.

## 8. Egress (guest → internet)
- `fetch`/`http.request` to non-loopback hosts → browser `fetch` from the **worker** (host origin, COEP applies): `credentials: 'omit'`, `mode: 'cors'`.
- With `egressProxy`, URL becomes `egressProxy + encodeURIComponent(url)`; the proxy must enforce its own allow-list and rate limits (integrator's responsibility; template in `examples/registry-proxy`).
- Requests to the host origin's own API from guest code are **blocked** by default (`ERR_EGRESS_BLOCKED`) so guest code can't ride the user's host session (workers run on the host origin!). Configurable allow-list.

## 9. Tests
Hello-world server (M3 exit test), streaming 50 MiB response, request body upload 10 MiB, 200 concurrent requests,
SW restart mid-session (use `chrome://serviceworker-internals`-equivalent `ServiceWorkerRegistration.unregister` + re-register in tests),
two tabs isolation, HMR round-trip, SPA deep link in subdomain mode, path-mode reload behaviour, egress blocked to host origin.
