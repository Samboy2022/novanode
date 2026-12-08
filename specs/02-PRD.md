# 02 — Product Requirements Document (PRD)

**Product:** NovaNode browser-native Node.js runtime · **Version:** 1.0 draft · **Date:** December 2026
**Priority keys:** **P0** must ship in v1.0 · **P1** should ship · **P2** could ship / later

---

## 1. Background and research findings

| # | Finding | Design consequence |
|---|---|---|
| 1 | `SharedArrayBuffer` and `Atomics.wait` in workers exist only in **cross-origin isolated** pages (COOP `same-origin` + COEP `require-corp` or `credentialless`). | Host page must send these headers (FR-1.3). Detect `crossOriginIsolated` at boot and enter degraded mode if false (FR-1.4). |
| 2 | `COEP: credentialless` lets cross-origin images/CDN files load without CORP headers; browser support for it is uneven (Safari lags). | Default header is `credentialless`; docs give a `require-corp` variant (06). |
| 3 | WebContainers (StackBlitz) is free only for open source / personal use; commercial use needs a licence. | Business reason for owning the engine (01 §2). |
| 4 | Vite 8 (stable March 2026) replaced esbuild + Rollup with **Rolldown** (Rust). Rolldown 1.0 went stable in May 2026. | Two bundler paths: Vite 7 via `esbuild-wasm` + `@rollup/browser`; Vite 8 via Rolldown's `wasm32-wasi` binding (FR-9). |
| 5 | `@tailwindcss/oxide-wasm32-wasi` is a `wasm32-wasip1-threads` build made for environments like StackBlitz; Tailwind has shipped fixes specifically for WebContainers file scanning. | WASI host must support threads + shared memory (FR-9.4). Tailwind v4 is unavailable in degraded mode. |
| 6 | The npm registry serves CORS headers for normal responses, but **404 responses lack CORS headers**, so the browser cannot tell "not found" from "network error". | Optional registry proxy normalises 404s (FR-8.9); client treats opaque failures with retry + clear message. |
| 7 | The abbreviated metadata format (`Accept: application/vnd.npm.install-v1+json`) is much smaller than full packuments. | Registry client uses it by default (FR-8.1). |
| 8 | Open-source projects (almostnode, Nodebox approach, npm-in-browser) prove the approach is feasible but implement Node APIs one module at a time. | Polyfills are prioritised (P0/P1/P2) and measured against a curated compatibility list (NFR-11). |
| 9 | Mobile browsers kill tabs that use too much memory; low-RAM Android phones are common in the target market. | Memory budget per runtime, lean worker spawn, lazy `node_modules` (NFR-3). |

## 2. Scope
See `01-PROJECT-OVERVIEW.md` §5. Everything below is in scope for v1.0 unless marked P2.

## 3. Roles and capability matrix

NovaNode has no login. "Roles" are **callers** of the runtime. Capabilities are enforced by API design and
origin separation, not by passwords.

| Capability | Integrator (host app code) | End user (terminal) | AI agent (via host) | Guest code (inside workers) |
|---|---|---|---|---|
| Boot / dispose runtime | ✅ | | via host | |
| Read/write files via SDK | ✅ | via editor | ✅ | via `fs` polyfill (own runtime only) |
| Spawn processes | ✅ | ✅ (shell) | ✅ | ✅ (`child_process`, scoped to runtime) |
| Install packages | ✅ | ✅ (`npm`) | ✅ | ✅ (`npm` as child process) |
| Open virtual ports | | | | ✅ |
| Access host DOM / cookies / storage | ✅ | | | ❌ never |
| Make network requests | ✅ | | | ✅ via `fetch`/`http.request` egress policy (FR-7.9) |
| Read other tabs' runtimes | ❌ | ❌ | ❌ | ❌ |

## 4. Functional requirements

### FR-1 Boot, SDK and lifecycle
| ID | Requirement | Priority |
|---|---|---|
| FR-1.1 | `Runtime.boot(options)` returns a `Runtime` once the kernel, worker pool and Service Worker are ready. | P0 |
| FR-1.2 | Boot options include `workerUrl`, `serviceWorkerUrl`, `instanceId?`, `files?`, `snapshot?`, `env?`, `memoryBudgetMb?`, `registryUrl?`, `previewOrigin?`. | P0 |
| FR-1.3 | Boot verifies `self.crossOriginIsolated`; if true the runtime state becomes `ready` (full mode). | P0 |
| FR-1.4 | If not isolated, the runtime boots in `degraded` state, reports which features are disabled via `runtime.features`, and never throws on boot for this reason. | P0 |
| FR-1.5 | `runtime.dispose()` terminates all workers, unregisters the instance from the Service Worker and frees shared buffers. | P0 |
| FR-1.6 | Only one runtime per tab per `instanceId`; a second `boot` with the same id returns an error `ERR_RUNTIME_EXISTS`. | P0 |
| FR-1.7 | The SDK exposes typed events: `server-ready`, `server-close`, `process-exit`, `fs-change`, `install-progress`, `error`, `memory-pressure`. | P0 |

### FR-2 Virtual filesystem
| ID | Requirement | Priority |
|---|---|---|
| FR-2.1 | Files, directories and symlinks with `mode`, `inode`, `atimeMs`, `mtimeMs`, `ctimeMs`, `birthtimeMs`, `size`, `nlink`. | P0 |
| FR-2.2 | Paths are POSIX, absolute after normalisation, max 4,096 bytes total and 255 bytes per segment. | P0 |
| FR-2.3 | Errors are Node-shaped (`code`, `errno`, `syscall`, `path`): `ENOENT`, `EEXIST`, `EISDIR`, `ENOTDIR`, `ENOTEMPTY`, `ELOOP`, `EACCES`, `EINVAL`, `EBADF`, `EMFILE`, `ENOSPC`. | P0 |
| FR-2.4 | Symlink resolution follows at most 40 hops then throws `ELOOP`. | P0 |
| FR-2.5 | Watchers emit `change` / `rename` events within 5 ms of a write, for exact paths and recursive directory watches. | P0 |
| FR-2.6 | SDK `runtime.fs` offers `readFile`, `writeFile`, `mkdir`, `readdir`, `rm`, `rename`, `stat`, `watch`, `mount(tree)`, `export(path)`. | P0 |
| FR-2.7 | `mount(tree)` accepts a nested JSON tree `{ 'src': { 'main.tsx': { file: { contents } } } }` compatible with the WebContainers tree shape. | P1 |
| FR-2.8 | Total volume size is capped by `memoryBudgetMb` (default 512); writes beyond the cap throw `ENOSPC`. | P0 |
| FR-2.9 | File descriptors (`open`, `read`, `write`, `close`, `fstat`) with a per-process limit of 1,024 → `EMFILE`. | P0 |

### FR-3 Shared memory and synchronous calls
| ID | Requirement | Priority |
|---|---|---|
| FR-3.1 | In full mode, workers read files synchronously from SharedVFS without messaging the kernel. | P0 |
| FR-3.2 | Reads are consistent: a read never returns a mix of two versions of a file (version check + retry). | P0 |
| FR-3.3 | Compaction runs automatically when waste > 16 MiB or tombstones > 25 % of entries, without blocking readers for > 20 ms. | P0 |
| FR-3.4 | Synchronous kernel calls (`execSync`, `spawnSync`, sync writes, `fs.watch` setup) use SyncChannel and block the calling worker only. | P0 |
| FR-3.5 | Sync results larger than one slot (16 KiB) are delivered in chunks transparently. | P0 |
| FR-3.6 | In degraded mode, sync file reads use the worker's local snapshot + overlay; `execSync`/`spawnSync` throw `ERR_SYNC_UNAVAILABLE`. | P0 |

### FR-4 Processes
| ID | Requirement | Priority |
|---|---|---|
| FR-4.1 | `runtime.spawn(command, args, { cwd, env, terminal? })` returns a `ProcessHandle` with `pid`, `stdin` (WritableStream), `stdout`/`stderr` (ReadableStream), `exit` (Promise<number>), `kill(signal)`, `resize(cols, rows)`. | P0 |
| FR-4.2 | PIDs start at 100 and increase monotonically; PID 1 is the kernel itself. | P0 |
| FR-4.3 | Signals `SIGINT`, `SIGTERM`, `SIGKILL`, `SIGWINCH` are supported; `SIGKILL` terminates the worker within 100 ms. | P0 |
| FR-4.4 | Exit codes follow Node: `0` success, `1` uncaught error, `128+n` for signal `n`, `130` for Ctrl-C. | P0 |
| FR-4.5 | Child processes (`child_process.spawn/exec/fork`) appear as children of the calling PID and are killed when the parent exits unless `detached`. | P0 |
| FR-4.6 | A warm pool of 1–2 pre-initialised workers makes spawn-to-first-instruction ≤ 50 ms. | P0 |
| FR-4.7 | `worker_threads.Worker` is backed by a sibling Process Worker sharing the parent's PID group. | P1 |
| FR-4.8 | `runtime.ps()` lists processes: pid, ppid, command, status, cpu time, memory estimate, ports. | P1 |
| FR-4.9 | Max concurrent processes per runtime: 32 (configurable) → `EAGAIN`. | P0 |

### FR-5 Script engine
| ID | Requirement | Priority |
|---|---|---|
| FR-5.1 | Resolve modules with Node's algorithm: builtins, relative/absolute paths with extension probing, bare specifiers via `node_modules` walk, `exports`/`imports` with conditions. | P0 |
| FR-5.2 | Run CommonJS with `require`, `module`, `exports`, `__filename`, `__dirname`, `require.resolve`, `require.cache`. | P0 |
| FR-5.3 | Run ESM with static/dynamic `import`, live bindings, `import.meta.url/dirname/filename/resolve`, top-level await, JSON imports. | P0 |
| FR-5.4 | Strip TypeScript types preserving line and column positions; `enum` and `namespace` are transformed, not dropped. | P0 |
| FR-5.5 | Transform JSX/TSX when the file extension or a pragma requires it. | P1 |
| FR-5.6 | Cache transforms keyed by `(path, mtimeMs, contentHash, transformerVersion)`. | P0 |
| FR-5.7 | Process exits only when the event loop is empty: no pending timers, open servers, sockets, stdin listeners or ref'd handles. | P0 |
| FR-5.8 | Uncaught exceptions print a Node-style stack with correct original file paths and line numbers. | P0 |
| FR-5.9 | `node --input-type`, `-e`, `-p`, `--import`, `--require` flags. | P1 |

### FR-6 Node core polyfills
| ID | Requirement | Priority |
|---|---|---|
| FR-6.1 | P0 boot modules: `fs`, `fs/promises`, `path`, `url`, `events`, `buffer`, `process`, `os`, `util`, `stream` (+ `stream/promises`, `stream/web`), `string_decoder`, `timers` (+ promises), `assert`, `querystring`, `module`, `console`, `tty`. | P0 |
| FR-6.2 | P0 server modules: `http`, `https`, `net`, `http2` (stub that throws `ERR_NOT_SUPPORTED`), `dns` (lookup → localhost only). | P0 |
| FR-6.3 | `crypto`: `createHash`, `createHmac`, `randomBytes`, `randomUUID`, `randomFillSync`, `webcrypto`, `timingSafeEqual`, `pbkdf2(Sync)`. | P0 |
| FR-6.4 | `zlib`: gzip/gunzip/deflate/inflate (sync + stream), brotli decompress (sync), brotli compress (P1). | P0 |
| FR-6.5 | `child_process`, `worker_threads`, `readline`, `perf_hooks`, `async_hooks` (AsyncLocalStorage), `vm`, `v8` (stubs). | P1 |
| FR-6.6 | Unknown builtins throw `ERR_UNKNOWN_BUILTIN_MODULE` with the module name; known-but-unsupported APIs throw `ERR_NOT_SUPPORTED_IN_BROWSER` naming the API. | P0 |
| FR-6.7 | `process.platform = 'linux'` and `process.arch = 'x64'` (packages branch on these values; `wasm32` would break many of them). `process.versions.novanode` and `process.env.NOVANODE = '1'` let code detect the runtime. | P0 |

### FR-7 Virtual networking
| ID | Requirement | Priority |
|---|---|---|
| FR-7.1 | `server.listen(port)` registers the port in the PortRegistry and emits `server-ready` with `{ port, url }`. | P0 |
| FR-7.2 | `listen(0)` assigns a free port starting at 3000. A taken port throws `EADDRINUSE`. | P0 |
| FR-7.3 | The Runtime SW serves `/__virtual__/{instanceId}/{port}/{path}` by proxying to the owning process and streaming the response. | P0 |
| FR-7.4 | Root-relative requests from a preview client (`/@vite/client`, `/src/main.tsx`) route to the preview's `{instanceId, port}` via client tracking. | P0 |
| FR-7.5 | WebSocket servers (`ws`, Vite HMR) work between the preview iframe and the owning process. | P0 |
| FR-7.6 | For `text/html` responses the SW injects the preview bridge script before `</head>`. | P0 |
| FR-7.7 | Host-app routes are never intercepted (exclusion list + `/__virtual__` namespace). | P0 |
| FR-7.8 | Two tabs never receive each other's preview traffic. | P0 |
| FR-7.9 | Outbound `http.request`/`fetch` from guest code go through browser `fetch` subject to CORS; failures carry `ERR_EGRESS_CORS` with a hint. Optional host-provided egress proxy. | P1 |
| FR-7.10 | Request/response bodies stream in chunks of ≤ 64 KiB; maximum request body 50 MiB. | P0 |

### FR-8 Package manager
| ID | Requirement | Priority |
|---|---|---|
| FR-8.1 | Fetch abbreviated metadata from `registryUrl` (default `https://registry.npmjs.org`). | P0 |
| FR-8.2 | Resolve semver ranges, dist-tags, `npm:` aliases, `peerDependencies` (auto-install like npm 7+), `optionalDependencies` with `os`/`cpu` filters (treat runtime as `linux`/`x64` + WASM companions). | P0 |
| FR-8.3 | Build a hoisted `node_modules` tree, nesting only on conflicts; write `package-lock.json` v3. | P0 |
| FR-8.4 | Download tarballs with 8–12 concurrent requests, verify `integrity` (sha512), extract into MemoryVolume. | P0 |
| FR-8.5 | Create `.bin` shims from `bin` fields. | P0 |
| FR-8.6 | Cache metadata (TTL 10 min) and tarballs (content-addressed by integrity, LRU 1 GiB default) in IndexedDB. | P0 |
| FR-8.7 | Commands: `npm install [pkgs] [-D] [-E]`, `npm uninstall`, `npm run <script>`, `npm init -y`, `npm ls`, `npx <bin>`. | P0 |
| FR-8.8 | Lifecycle scripts (`preinstall`, `install`, `postinstall`) are **not run by default**; an allow-list per package can enable them. | P0 |
| FR-8.9 | `registryUrl` can point to a NovaNode registry proxy that adds CORS to 404s and caches near users. | P1 |
| FR-8.10 | After install, native packages with known WASM companions get them installed and wired (FR-9.5). | P0 |
| FR-8.11 | Progress events: resolving / fetching / extracting / linking / seeding / done / failed with counts and bytes. | P0 |

### FR-9 Bundlers, WASM and WASI
| ID | Requirement | Priority |
|---|---|---|
| FR-9.1 | `esbuild` package resolves to a polyfill backed by `esbuild-wasm` (`transform`, `build`, `context`, plugins). | P0 |
| FR-9.2 | `rollup` resolves to a polyfill backed by `@rollup/browser`, with FS-reading plugin and `bundle.write` → VFS. | P0 |
| FR-9.3 | `rolldown` (Vite 8) loads its `wasm32-wasi` binding through the WASI host. | P1 |
| FR-9.4 | WASI Preview 1 host with threads (`wasi-threads`), backed by WorkerVFS; supports `fd_*`, `path_*`, `environ_*`, `args_*`, `clock_*`, `random_get`, `poll_oneoff`, `proc_exit`. | P0 |
| FR-9.5 | `lightningcss` → `lightningcss-wasm`; `@tailwindcss/oxide` → `@tailwindcss/oxide-wasm32-wasi`. | P0 |
| FR-9.6 | Compiled `WebAssembly.Module`s are cached in IndexedDB keyed by URL + sha256. | P0 |
| FR-9.7 | Vite dev server with React plugin, Tailwind plugin and HMR works end-to-end. | P0 |
| FR-9.8 | `vite build` produces `/dist` inside MemoryVolume. | P0 |

### FR-10 Shell and terminal
| ID | Requirement | Priority |
|---|---|---|
| FR-10.1 | Parse: pipelines, `&&`, `||`, `;`, `&`, redirections (`>`, `>>`, `<`, `2>`, `2>&1`, `&>`), quoting, escapes, `VAR=x cmd`, `$VAR`, `${VAR:-d}`, `$(cmd)`, backticks, globs (`*`, `?`, `[a-z]`, `**` with globstar), subshells `( … )`, `{ …; }`, comments. | P0 |
| FR-10.2 | Builtins: `cd`, `pwd`, `echo`, `printf`, `export`, `unset`, `env`, `set`, `alias`, `which`, `type`, `true`, `false`, `exit`, `source`/`.`, `history`, `clear`, `jobs`, `fg`, `kill`. | P0 |
| FR-10.3 | Coreutils as JS commands: `ls`, `cat`, `cp`, `mv`, `rm`, `mkdir`, `rmdir`, `touch`, `ln`, `head`, `tail`, `wc`, `grep`, `sed` (s///, basic), `find`, `sort`, `uniq`, `tree`, `du`, `chmod`, `date`, `sleep`, `xargs`, `tee`. | P0 |
| FR-10.4 | Line editing: arrows, Home/End, Ctrl-A/E/K/U/W/L/C/D, history (up/down, persisted 1,000 lines), Tab completion for commands and paths. | P0 |
| FR-10.5 | Raw mode for programs that ask for it (`process.stdin.setRawMode(true)`), so interactive CLIs (prompts, Vite shortcuts) work. | P0 |
| FR-10.6 | Terminal resize sends `SIGWINCH` and updates `process.stdout.columns/rows`. | P0 |
| FR-10.7 | `PATH` lookup order: builtins → `./node_modules/.bin` (walk up) → `/usr/local/bin` shims (`node`, `npm`, `npx`). | P0 |
| FR-10.8 | Exit status `$?`, `set -e` honoured in `npm run` scripts. | P1 |

### FR-11 Persistence
| ID | Requirement | Priority |
|---|---|---|
| FR-11.1 | `runtime.fs.snapshot()` returns a binary snapshot; `boot({ snapshot })` restores it. | P0 |
| FR-11.2 | Auto-save the project (excluding `node_modules`, `.vite`, `dist`) to OPFS every 2 s after changes (debounced) and on `visibilitychange`. | P0 |
| FR-11.3 | `node_modules` is rebuilt from the lockfile + tarball cache on reload instead of being saved. | P0 |
| FR-11.4 | `runtime.storage.usage()` reports bytes used per store; `clearCaches()` empties them. | P1 |

### FR-12 Preview and developer tools
| ID | Requirement | Priority |
|---|---|---|
| FR-12.1 | `runtime.previewUrl(port, path?)` returns the URL to load in an iframe. | P0 |
| FR-12.2 | The preview bridge reports console messages, uncaught errors, unhandled rejections, and URL changes to the host via `postMessage`. | P0 |
| FR-12.3 | Error overlay data (file, line, column, frame) is available to the host for "fix with AI" features. | P1 |
| FR-12.4 | Optional DOM inspector: hover highlight + element selection message with a CSS selector and source hint. | P2 |

### FR-13 Publish and export
| ID | Requirement | Priority |
|---|---|---|
| FR-13.1 | `runtime.publish({ command: 'npm run build', outDir: 'dist' })` runs the build, then returns a `Blob` zip (via `fflate`). | P0 |
| FR-13.2 | Before a production build, dev-server workers are stopped and `.vite` + `dist` are cleared (prevents OOM). | P0 |
| FR-13.3 | `runtime.fs.export('/project', { format: 'zip' })` downloads the whole project without `node_modules`. | P1 |

### FR-14 Observability and diagnostics
| ID | Requirement | Priority |
|---|---|---|
| FR-14.1 | Structured logs from every subsystem with levels and a ring buffer of 5,000 entries. | P0 |
| FR-14.2 | `runtime.diagnostics()` returns: mode, features, processes, ports, memory per store, SharedVFS fill %, cache sizes, versions. | P0 |
| FR-14.3 | Worker crashes produce a crash report with the last 200 log lines and the active module. | P1 |
| FR-14.4 | Optional anonymous telemetry hook (host-provided) — off by default. | P2 |

## 5. Status models

**Runtime state** (must match 05 §6.1):
```
idle ──boot()──▶ booting ──isolated──▶ ready ──dispose()──▶ disposed
                    │                    ▲
                    ├──not isolated──▶ degraded ──dispose()──▶ disposed
                    └──fatal error──▶ failed
```

**Process status** (05 §6.2): `spawning → running → exiting → exited` · `running → killed` · `spawning|running → crashed`.

**Install job status** (05 §6.3): `queued → resolving → fetching → extracting → linking → seeding → done` · any → `failed` · any → `cancelled`.

**Port status:** `listening → closed`.

## 6. Non-functional requirements

| ID | Area | Requirement |
|---|---|---|
| NFR-1 | Performance | Targets in 01 §8. Main thread never blocked > 50 ms by the kernel (long tasks are chunked or moved to workers). |
| NFR-2 | Scalability | 32 processes, 64 open ports, 65,536 SharedVFS entries, 256 MiB SharedVFS data per runtime. |
| NFR-3 | Memory | Default budget 512 MiB for MemoryVolume; `memory-pressure` event at 80 %; refuse writes at 100 % (`ENOSPC`). |
| NFR-4 | Reliability | A crashing process never crashes the kernel; kernel survives worker OOM by restarting the pool. |
| NFR-5 | Security | Guest code never runs on the host origin's JS realm; preview on a separate origin; strict message schema validation (16). |
| NFR-6 | Privacy | No user code or file contents leave the device unless the host app sends them. Telemetry off by default. Nigeria Data Protection Act 2023 / GDPR friendly by design. |
| NFR-7 | Compatibility | Chromium ≥ 120, Firefox ≥ 120 full mode; Safari ≥ 17 degraded mode. |
| NFR-8 | Bundle size | SDK ≤ 120 KB gzip; `__worker__.js` ≤ 900 KB gzip (WASM tools lazy-loaded); SW ≤ 20 KB gzip. |
| NFR-9 | Accessibility | Terminal supports screen-reader mode (`screenReaderMode`), high-contrast theme, font scaling (03). |
| NFR-10 | Maintainability | 80 % line coverage on kernel + engine; public API documented with TSDoc; no circular imports (lint rule). |
| NFR-11 | Ecosystem | ≥ 90 % pass rate on the curated compatibility list (15 §6). |
| NFR-12 | Offline | After first successful load + install, the template project boots and runs with no network. |
| NFR-13 | Determinism | Same lockfile ⇒ identical `node_modules` tree byte-for-byte. |
| NFR-14 | Localisation | Error messages in English; message catalogue structure allows translation (P2). |

## 7. Business rules (canonical)

1. The MemoryVolume on the main thread is the **only** writer. Workers send writes to the kernel; the kernel applies them and updates SharedVFS.
2. A process can only see its own runtime's filesystem and ports.
3. Ports are owned by exactly one PID; when the PID exits, its ports close and `server-close` fires.
4. `react` and `react-dom` versions must match exactly; the installer refuses a tree that breaks this unless `--force`.
5. Any change to `package.json` or the lockfile clears `node_modules/.vite` (Vite pre-bundle cache).
6. When multiple JSX/TSX and CSS files are written in one batch through the SDK, CSS entry files are touched last so Tailwind rescans.
7. Lifecycle scripts never run unless allow-listed.
8. Nothing from guest code is ever `eval`'d on the main thread.
9. The default memory budget may be raised by the integrator but never above 2,048 MiB.
10. Degraded mode must be reported honestly: features that cannot work return `ERR_FEATURE_UNAVAILABLE_DEGRADED`, never silent failure.

## 8. Assumptions and dependencies
- Host app can set HTTP response headers (COOP/COEP/CORP) and serve two static files at its root.
- A second origin (e.g. `preview.example.com` or `*.preview.example.com`) is available for previews.
- Users have at least 2 GB RAM devices for the React template; smaller devices run plain Node scripts.
- npm registry and jsDelivr remain reachable; a proxy can be swapped in via `registryUrl` / `wasmCdnUrl`.

## 9. Acceptance of v1.0
v1.0 ships when: all P0 FRs pass automated tests in Chromium and Firefox; degraded mode passes its subset in WebKit;
the React 19 + Vite + Tailwind 4 template meets 01 §8 targets on the reference Android device; the security review
in 16 has no open High findings; and the compatibility list reaches ≥ 90 %.
