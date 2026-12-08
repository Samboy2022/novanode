# 01 — Project Overview & Introduction

**Product:** NovaNode — a browser-native Node.js runtime (working codename)
**Type:** TypeScript library (Host SDK) + two static runtime artifacts (`__worker__.js`, `__runtime_sw__.js`)
**Owner:** Samboy · Misnova Technologies Ltd · **Version:** Draft 1.0 · **Date:** December 2026

---

## 1. The idea in one paragraph

A normal online code editor sends your code to a server, runs it in a container, and streams results back.
That costs money per user, adds latency, and needs a fleet of servers. NovaNode does the opposite: it runs the
**whole development environment inside the user's browser tab**. The user (or an AI agent) writes files, types
`npm install` and `npm run dev` in a terminal, and a React + Vite + Tailwind app appears in a preview pane with live
hot-reload. The only servers involved serve static files and (optionally) cache npm packages. This is the same
category of technology as StackBlitz WebContainers and CodeSandbox Nodebox, built from scratch so it can be owned,
customised and shipped commercially without a per-seat licence.

## 2. Why build it

| Driver | Explanation |
|---|---|
| **Licensing** | WebContainers is free for open source and personal use, but commercial production use needs a custom licence. Owning the engine removes that dependency for products like an AI app builder. |
| **Cost** | Server-side sandboxes cost compute per user per minute. In-browser execution costs almost nothing per user after the first page load. |
| **Latency & offline** | Edits, installs from cache and HMR happen locally in milliseconds; once cached, projects open offline. |
| **Control** | We decide which Node APIs exist, how the preview is secured, how AI agents drive it, and how it is branded. |
| **Market** | Nigerian/African developers and students often have limited bandwidth and no powerful laptop. A runtime that caches aggressively and needs no install fits that market. |

## 3. Who it is for

| Persona | Role in the system | What they need |
|---|---|---|
| **Integrator** (e.g. Samboy building an AI app builder) | Embeds the SDK in a host app | A small, typed API: `boot`, `fs`, `spawn`, `createTerminal`, `onServerReady`. |
| **End user** (e.g. Amina, a Kano student learning React) | Types in the terminal, edits files | `npm install`, `npm run dev`, live preview, clear errors. |
| **AI agent** | Writes files and runs commands programmatically | Deterministic APIs, machine-readable errors, exit codes, logs. |
| **Runtime maintainer** | Builds and fixes NovaNode | Clear subsystem boundaries, tests, diagnostics. |

## 4. What it does (capability list)

1. **Boot** a runtime in under 1.5 s on a warm cache; detect cross-origin isolation and fall back to *degraded mode*.
2. **Filesystem:** POSIX-like in-memory filesystem with symlinks, permissions, watchers, persistence to OPFS.
3. **Processes:** run `node file.js`, `npm`, `npx`, binaries in `node_modules/.bin`, and shell pipelines; each process is a Web Worker with its own PID, stdio, env, cwd, signals and exit code.
4. **Node compatibility:** 50+ core modules implemented on browser primitives (P0: `fs`, `path`, `events`, `stream`, `buffer`, `process`, `http`, `net`, `crypto`, `zlib`, `child_process`, `url`, `util`, `os`, `module`, `timers`, `worker_threads`).
5. **Modules:** CommonJS, ESM, TypeScript, JSX/TSX, `package.json` `exports`/`imports`, top-level await.
6. **npm:** install from registry.npmjs.org with semver resolution, hoisting, lockfile, bin shims, caching, and automatic WASM companions for native packages.
7. **Networking:** `http.createServer().listen(port)` becomes a URL the preview iframe can load; WebSockets for HMR.
8. **Bundlers:** Vite 7 (esbuild-wasm + Rollup) and Vite 8 (Rolldown WASI), PostCSS, LightningCSS, Tailwind CSS v4 Oxide.
9. **Shell & terminal:** bash-like interpreter (pipes, redirects, `&&`, `||`, env, globs, subshells, job control basics) rendered in `xterm.js`.
10. **Publish:** run `vite build` in-browser, zip `/dist`, hand the zip to the host app.
11. **Diagnostics:** process table, memory usage, logs, crash reports.

## 5. Scope

### In scope for v1.0
- Chromium browsers (Chrome, Edge, Brave, Opera) desktop and Android: full mode.
- Firefox desktop: full mode (best-effort, tested in CI).
- Safari / iOS: **degraded mode** (no SharedArrayBuffer guarantees; Tailwind v4 Oxide unavailable; see 05 §11).
- Guest stack officially supported: React 19 + Vite 7/8 + Tailwind 4 + TypeScript; plain Node scripts; Express-style HTTP servers.
- One runtime per tab, many tabs isolated by `instanceId`.

### Out of scope for v1.0 (non-goals)
- Native addons that have no WASM build (e.g. `bcrypt` native, `sharp`). We show a clear error and suggest a pure-JS alternative.
- Real TCP/UDP sockets to the internet (`net.connect('db.example.com', 5432)`). Only `fetch`-style HTTP egress through the browser.
- Running databases that need native processes (MySQL, Postgres). SQLite via WASM is P2.
- Python, PHP, Go toolchains. (Possible future modules using their WASM builds.)
- Next.js production server, Docker, systemd, `sudo`.
- Multi-user real-time collaboration (the host app may add it on top of the filesystem API).

## 6. Technology summary

| Layer | Choice | Why |
|---|---|---|
| Language | TypeScript 5.x (strict) | Types for the protocol, the SDK and polyfills. |
| Library build | Vite library mode: ESM SDK + IIFE `__worker__.js` + IIFE `__runtime_sw__.js` | Single toolchain; static artifacts served from host's public root. |
| Parsing | `acorn` + `acorn-jsx` + `acorn-walk` | Small, fast, ESTree output for the ESM→CJS transform. |
| Module resolution | `resolve.exports` + own Node resolution algorithm | Correct `exports`/`imports` conditions. |
| Compression | Native `DecompressionStream('gzip')`; `pako` fallback; `brotli` (decode) | Native is fastest; pako for sync paths (`zlib.gunzipSync`). |
| Hashing | `@noble/hashes` | Sync SHA-1/256/512, MD5-free; HMAC for `crypto.createHash/createHmac`. |
| WASM tools | `esbuild-wasm`, `@rollup/browser`, Rolldown `wasm32-wasi` binding, `lightningcss-wasm`, `@tailwindcss/oxide-wasm32-wasi` | Run the native toolchain inside workers. |
| WASI host | Own WASI Preview 1 implementation + `@napi-rs/wasm-runtime`/emnapi glue | Oxide and Rolldown are napi-rs WASI builds. |
| Terminal | `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-web-links` | Industry standard. |
| Persistence | OPFS (snapshots), IndexedDB (metadata, tarballs, compiled `WebAssembly.Module`s) | Large quotas, binary-friendly. |
| Testing | Vitest (unit, Node + browser mode), Playwright (E2E across Chromium/Firefox/WebKit) | See 15. |
| Optional edge | Cloudflare Worker (or Laravel endpoint) as **registry proxy** | CORS on 404s, caching close to Nigerian users. |

## 7. Milestones

| Milestone | Name | Exit test ("done when…") | Estimate (1 senior dev) |
|---|---|---|---|
| **M0** | Foundation | Repo, CI, three build outputs, COOP/COEP dev server, test harness green. | 1–2 weeks |
| **M1** | VFS core | MemoryVolume POSIX suite passes; SharedVFS read/compaction; SyncChannel round-trip in a worker. | 3–4 weeks |
| **M2** | Script engine | Worker runs a multi-file CJS + ESM + TS script from MemoryVolume and prints to stdout. | 4–6 weeks |
| **M3** | Virtual HTTP | `http.createServer` script serves "Hello World" to an iframe at `/__virtual__/demo/3000/`. | 3–4 weeks |
| **M4** | npm | `install(['react','react-dom','vite','@vitejs/plugin-react'])` < 15 s cold on 20 Mbps, < 1.5 s warm. | 4–6 weeks |
| **M5** | Vite + Tailwind | `npm run dev` boots React 19 + Tailwind 4 in preview with HMR < 300 ms on edit. | 8–12 weeks |
| **M6** | Shell & publish | `npm install && npm run dev` typed in xterm works; Publish produces a zip of `/dist`. | 3–4 weeks |
| **M7** | Hardening v1.0 | Security review, degraded mode, memory budgets, docs, examples, 1.0 tag. | 4–6 weeks |

Total: roughly **8–12 months** for one strong developer; **4–6 months** for a team of three.
The original draft spec claimed "< 5 s" npm installs; that is realistic only from cache or via a nearby registry proxy, so v1 targets are set above.

## 8. Success metrics (v1.0)

| Metric | Target |
|---|---|
| Cold boot to `ready` (assets cached) | ≤ 1.5 s on a mid-range Android phone (4 GB RAM) |
| `node hello.js` spawn-to-output | ≤ 150 ms with a warm worker pool |
| Warm `npm install` for the React + Vite + Tailwind template | ≤ 1.5 s |
| Vite dev server first page in preview | ≤ 6 s cold, ≤ 2.5 s warm |
| HMR edit-to-paint | ≤ 300 ms |
| Peak tab memory for the template project | ≤ 700 MB |
| Compatibility suite (curated npm package list, see 15) | ≥ 90 % pass |

## 9. Key risks (summary — full list in 16 and 05)

1. **Ecosystem churn** — Vite 8 moved to Rolldown in 2026; bundler polyfills must track upstream. Mitigation: support matrix + pinned template versions.
2. **Memory** — `node_modules` is large; mobile tabs get killed. Mitigation: lean spawn, lazy reads, compaction, budgets.
3. **Security** — untrusted npm code runs as JavaScript. Mitigation: separate preview origin, no host secrets in workers, strict message validation.
4. **Safari** — limited cross-origin isolation support. Mitigation: degraded mode with honest feature flags.
5. **Scope creep** — "support every npm package" never ends. Mitigation: curated compatibility list, clear errors for the rest.

## 10. Related documents
`02-PRD.md` (requirements) · `05-ARCHITECTURE.md` (design) · `04-EPICS-AND-STORIES.md` (work plan) · `06-DEPLOYMENT-AND-DEV-SETUP.md` (setup).
