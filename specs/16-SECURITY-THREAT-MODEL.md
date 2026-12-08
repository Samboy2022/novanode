# 16 — Security & Threat Model

NovaNode runs **untrusted code** (any npm package, any AI-generated script) inside the user's browser, next to the
host app that holds the user's session. This file lists what can go wrong and the control for each.

---

## 1. Assets
| Asset | Where it lives |
|---|---|
| Host session (cookies, tokens, localStorage) | Host origin |
| User project files | MemoryVolume, OPFS (host origin) |
| Integrator secrets (API keys) | Host app — must **never** be put in guest `env` |
| Caches (tarballs, wasm) | IDB (host origin) |
| User's device resources | CPU, RAM, storage quota |

## 2. Trust boundaries
```
[Host page JS]  trusted
   │ postMessage (validated)
[Process Workers]  UNTRUSTED code, but host origin  ← biggest risk: same-origin fetch, IDB access
   │ MessagePort (validated)
[Runtime SW @ preview origin]  trusted code, untrusted data
   │ fetch
[Preview iframe @ preview origin]  UNTRUSTED code, different origin
```

> **Key fact:** Web Workers inherit their creator's origin. Guest code in a Process Worker therefore runs **on the host origin**: it can call `fetch('/api/…')` with cookies, open the host's IndexedDB, and read OPFS. Controls in §3 exist mainly for this.

## 3. Threats and controls

| # | Threat | Control | Residual risk |
|---|---|---|---|
| T1 | Guest code in a worker calls host APIs with the user's cookies | Wrap `fetch`/`XMLHttpRequest`/`WebSocket`/`EventSource` in workers: block host-origin URLs (`ERR_EGRESS_BLOCKED`), force `credentials: 'omit'`. **Recommended:** host API auth uses `Authorization` headers from memory (not cookies) and sets `SameSite=Strict` cookies + CSRF tokens. | Workers have no DOM, so guest code can't grab a fresh `fetch` from a new iframe. The runtime keeps the original `fetch` in a closure and replaces the global with a non-writable, non-configurable property. Guest code could still find another route (e.g. a nested `new Worker` from a `blob:` URL), so treat this as **defence in depth, not a sandbox**: also block `Worker`/`SharedWorker` constructors in guest scope except through `worker_threads`. |
| T2 | Guest code reads host IndexedDB / Cache Storage / OPFS outside its project | Replace `indexedDB`, `caches`, `navigator.storage` in the guest-visible scope with `undefined` (wrapper parameters, as with `window`); kernel stores live in a **separate host-only worker**/main thread. | Same caveat as T1. Strongest option (P2): host the **Process Workers on the preview origin** via the relay iframe (workers created by the relay), so guest code never runs on the host origin at all. Tracked as hardening story S13.6. |
| T3 | Malicious preview page attacks host | Separate preview origin (11 §2); host validates `event.origin` and `event.source` on every message; host never `postMessage`s secrets to the preview. | — |
| T4 | Preview page accesses another tab's runtime | Per-tab `instanceId` (UUIDv4, 122 random bits); SW routes only by registered ports; subdomain mode isolates per origin. | — |
| T5 | Forged protocol messages (prototype pollution, oversized payloads) | Guards in `protocol.ts`; reject `__proto__`/`constructor` keys; size caps (08 §8.3); pid/worker binding. | — |
| T6 | Supply-chain attack via install scripts | Lifecycle scripts disabled by default (FR-8.8); integrity verification; optional deny-list hook `boot({ packageDenyList })`. | Malicious code in package's runtime code still runs when imported — inherent. |
| T7 | Tar path traversal / symlink escape | 12 §6 step 6. | — |
| T8 | Cache poisoning | Keys are integrity hashes; verify on read; wasm modules keyed by sha256. | — |
| T9 | Denial of service (infinite loops, fork bombs, memory) | Process limit 32, fd limit 1,024, port limit 64, memory budget, SIGKILL via `worker.terminate`, request body cap 50 MiB, SW timeouts. | Browser tab can still be slowed; user can kill processes from the UI. |
| T10 | Clickjacking / phishing inside preview | Preview iframe `sandbox="allow-scripts allow-forms allow-modals allow-popups allow-same-origin allow-downloads"` (same-origin needed for its own SW/storage); host shows the preview URL bar and a "Preview" badge. | Guest can still render a fake login form inside the preview — label previews clearly. |
| T11 | SW takeover / stale SW | SW served with `Cache-Control: no-cache`; versioned by build hash; only handles `/__virtual__` paths (path mode); relay pins expected SW version and re-registers on mismatch. | — |
| T12 | XSS into host via terminal output | xterm.js renders text, not HTML; links via addon open with `noopener`; host must never `innerHTML` process output. | Host-app responsibility. |
| T13 | Leaking project code | No telemetry by default; registry proxy sees only package names; logs stay local. | — |
| T14 | Spectre-style side channels | Cross-origin isolation is what *enables* SAB safely: COOP/COEP keep cross-origin documents out of the process. | — |
| T15 | Egress proxy abuse (open proxy) | Template proxy enforces host allow-list, per-IP rate limits, method/size limits; disabled by default. | Integrator config. |

## 4. Required HTTP headers
| Origin | Headers |
|---|---|
| Host pages | `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: credentialless` (or `require-corp`), `Content-Security-Policy` allowing `worker-src 'self' blob:`, `frame-src <previewOrigin>`, `script-src 'self' 'wasm-unsafe-eval'` (+ `'unsafe-eval'` **only in workers** — see note) |
| `__worker__.js` | `Cross-Origin-Embedder-Policy: credentialless`, `Cross-Origin-Resource-Policy: same-origin`, CSP with `'unsafe-eval'` (worker CSP is set by the worker script's own response headers) |
| Preview origin static files | `Cross-Origin-Embedder-Policy: credentialless`, `Cross-Origin-Resource-Policy: cross-origin`, `Cache-Control: no-cache` for SW + relay |

**Note on `unsafe-eval`:** the ScriptEngine needs `new Function`. Keep `'unsafe-eval'` **out of the host page CSP**; dedicated workers get their own CSP from their script response headers, so only `__worker__.js` is served with `'unsafe-eval'`.

## 5. Data protection
NovaNode processes everything locally. If the host app syncs projects to a server, the integrator is the data controller under the Nigeria Data Protection Act 2023 (and GDPR for EU users). NovaNode provides `runtime.storage.clearCaches()` and `SnapshotStore.delete(instanceId)` to support erasure requests.

## 6. Security review checklist (release gate)
- [ ] All protocol messages have guards and size caps; fuzz test 10k random messages without kernel crash.
- [ ] E2E security scenarios (15 §5 #9) pass.
- [ ] Headers verified on all three artifact types in staging (`curl -I`).
- [ ] No `eval`/`new Function` reachable from main-thread code (lint rule `no-new-func` on `src/sdk`, `src/vfs`, `src/threading` except worker-entry, `src/network`).
- [ ] Dependency audit of NovaNode's own deps; licences recorded.
- [ ] Threat T2 hardening decision recorded (worker-on-preview-origin or accepted risk).
