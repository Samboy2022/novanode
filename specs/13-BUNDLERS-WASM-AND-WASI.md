# 13 — Bundlers, WASM & WASI (Technical Spec)

Covers: how native-binary build tools run inside NovaNode — `esbuild` (via `esbuild-wasm`), `rollup` (via `@rollup/browser`),
`rolldown` (via its `wasm32-wasi` binding), `lightningcss` (via `lightningcss-wasm`), Tailwind CSS v4 Oxide
(`@tailwindcss/oxide-wasm32-wasi`), the WASI host, the napi-rs loader, `WasmModuleCache`, and the Vite support matrix.
Files: `src/polyfills/bundlers/*`, `src/polyfills/wasi/*`, `src/persistence/wasm-module-cache.ts`.

---

## 1. The problem

Modern JS tooling is written in Go/Rust and shipped as **native `.node` binaries** per platform
(`@esbuild/linux-x64`, `@rollup/rollup-linux-x64-gnu`, `@tailwindcss/oxide-linux-x64-gnu`, …). Browsers can't load
them. Every one of these tools also publishes a **WebAssembly** build. NovaNode's job: when a package asks for the
native tool, hand it a polyfill with the **same JavaScript API**, backed by the WASM build, with file-system access
wired to WorkerVFS.

## 2. Support matrix (re-verify each release)

| Guest toolchain | Path | Status target | Notes |
|---|---|---|---|
| **Vite 7.x** + `@vitejs/plugin-react` + Tailwind 4 | esbuild-wasm (dev transforms + dep optimiser) + `@rollup/browser` (build, `parseAst`) | **P0 / M5 exit test** | Most proven path (used by other in-browser runtimes). |
| **Vite 8.x** (Rolldown-powered, stable since March 2026) | Rolldown `wasm32-wasi` binding through WASI host + napi loader | **P1 / M7** | Vite 8 replaced esbuild + Rollup with Rolldown; Rolldown 1.0 stable May 2026. Needs WASI threads ⇒ full mode only. |
| Tailwind CSS 4.x (`@tailwindcss/vite` or PostCSS plugin) | `@tailwindcss/oxide-wasm32-wasi` (a `wasm32-wasip1-threads` build) + `lightningcss-wasm` | P0 (full mode) | Tailwind has shipped WebContainers-specific fixes to the WASI build (loading, file-change detection). Pin ≥ a version with those fixes. |
| Tailwind CSS 3.x (PostCSS, pure JS) | real package | P0 (all modes) | Offered as the degraded-mode alternative. |
| PostCSS, Autoprefixer, Babel, TypeScript `tsc` | real packages (pure JS) | P0 | `tsc` is slow but works. |
| SWC (`@swc/core`) | `@swc/wasm` | P2 | |
| Next.js dev | — | out of scope v1 | |

A template project (`examples/templates/react-vite-tailwind`) pins exact versions that CI proves; the AI/host app should create new projects from it.

## 3. Package polyfills

### 3.1 Interception rule
`ModuleResolver` (09 §3.1 step 2) resolves `esbuild`, `rollup`, `rollup/parseAst`, `rolldown` (+ its binding packages),
`lightningcss`, `@tailwindcss/oxide` to NovaNode polyfills **after** confirming the real package directory exists,
and passes the real package's `version` to the polyfill so it can load the matching companion (12 §9).

### 3.2 `esbuild` → `esbuild-wasm`
- Initialise once per worker: `initialize({ wasmModule, worker: false })` where `wasmModule` comes from `WasmModuleCache` (compiled from `node_modules/esbuild-wasm/esbuild.wasm` bytes). `worker: false` because we are already in a worker.
- `transform`: direct async call.
- `transformSync` / `buildSync`: esbuild-wasm's browser API is async-only. In full mode the polyfill runs a second esbuild-wasm instance in a helper **thread worker** and blocks the caller with `Atomics.wait` on a private SAB until the result arrives (a worker is allowed to block; the main thread never is). In degraded mode these calls throw `ERR_SYNC_UNAVAILABLE`.
- `build` / `context`: esbuild-wasm in the browser has **no file system**, so the polyfill injects a first plugin `novanode-fs`:
  - `onResolve({ filter: /.*/ })` → Node-style resolution with esbuild semantics (`mainFields`, `conditions`, `resolveExtensions`, `nodePaths`, `alias`, tsconfig paths) implemented via our ModuleResolver + `resolve.exports`, honouring the user plugins' own `onResolve` first (user plugins are ordered before ours, as esbuild would).
  - `onLoad({ filter: /.*/ })` → read bytes from WorkerVFS, pick loader by extension or `loader` option.
  - Forces `write: false`; then writes `outputFiles` to WorkerVFS when the user asked `write: true` (default), and returns a result shaped like native esbuild (`outputFiles` only when `write: false`).
- `context().watch()` → re-run `rebuild()` on WorkerVFS watch events for the input graph; `serve()` → `ERR_NOT_SUPPORTED_IN_BROWSER` (Vite does not use it).
- `analyzeMetafile`, `formatMessages`, `version` delegated.

### 3.3 `rollup` → `@rollup/browser`
- `rollup(options)` with an injected **first** plugin `novanode-fs` implementing `resolveId` (Node resolution when other plugins return null) and `load` (WorkerVFS read).
- `bundle.write(outputOptions)` → `bundle.generate()` then write each chunk/asset to WorkerVFS (respect `dir`/`file`, `sourcemap: true` writes `.map`).
- `watch()` → implement with WorkerVFS watchers + `rollup()` re-run (Vite 7 build `--watch`).
- `rollup/parseAst` (used by Vite in dev) → `parseAst` / `parseAstAsync` from the browser build.
- `VERSION` reflects the real package version for plugin compatibility checks.

### 3.4 `rolldown` (Vite 8)
- Rolldown's JS layer is a normal package that `require`s a napi binding (`@rolldown/binding-<platform>`). The binding resolution hook in our resolver maps any `@rolldown/binding-*` request to `@rolldown/binding-wasm32-wasi`, loaded through §5.
- Rolldown reads files itself through WASI `path_open`/`fd_read` → WASI host must map the preopened dir `/` to WorkerVFS (§4).
- Rolldown uses threads (`wasm32-wasip1-threads`) → requires shared `WebAssembly.Memory` → full mode only; degraded mode prints: `Vite 8 needs shared memory. Use Vite 7 or open in Chrome/Edge/Firefox.`
- **Spike story** (04 E9) decides between loader strategy A and B (§5.2) before full implementation.

### 3.5 `lightningcss` → `lightningcss-wasm`
Expose `transform`, `bundle`, `bundleAsync` (custom resolver reads WorkerVFS), `transformStyleAttribute`, `browserslistToTargets`, `Features`, `composeVisitors`. Initialise with `await init(wasmModule)` at first use; sync functions after a one-time async init are made safe by **pre-initialising during worker warm-up when `lightningcss` exists in `node_modules`** (checked via SharedVFS).

### 3.6 `@tailwindcss/oxide` → `@tailwindcss/oxide-wasm32-wasi`
- Oxide's `Scanner` walks source files to collect class candidates. Its WASI build reads the file system via WASI → backed by WorkerVFS.
- **Change detection:** Tailwind decides what to rescan based on file mtimes. Our monotonic mtime clock (07 §2.4) guarantees distinct mtimes; business rule 02 §7.6 (touch CSS entry files last in batch writes) handles AI-generated multi-file writes.
- Threads: the package is `wasm32-wasip1-threads` → full mode only.

## 4. WASI host (`src/polyfills/wasi/wasi-host.ts`)

Implements **WASI Preview 1** (`wasi_snapshot_preview1`) imports for modules instantiated inside Process Workers, and the
`node:wasi` class API (`new WASI({ version: 'preview1', args, env, preopens, returnOnExit })`, `wasi.start/initialize`, `wasi.getImportObject()`).

| Syscall group | Functions | Backing |
|---|---|---|
| args/env | `args_get`, `args_sizes_get`, `environ_get`, `environ_sizes_get` | process args/env |
| clocks | `clock_time_get`, `clock_res_get` | `performance.now()` + `Date.now()` |
| random | `random_get` | `crypto.getRandomValues` (chunked 64 KiB) |
| fds | `fd_read`, `fd_write`, `fd_pread`, `fd_pwrite`, `fd_seek`, `fd_tell`, `fd_close`, `fd_sync`, `fd_datasync`, `fd_fdstat_get`, `fd_fdstat_set_flags`, `fd_filestat_get`, `fd_filestat_set_size`, `fd_filestat_set_times`, `fd_prestat_get`, `fd_prestat_dir_name`, `fd_readdir`, `fd_renumber`, `fd_advise`, `fd_allocate` | WorkerVFS (sync reads via SharedVFS, sync writes via SyncChannel) |
| paths | `path_open`, `path_filestat_get`, `path_filestat_set_times`, `path_create_directory`, `path_remove_directory`, `path_unlink_file`, `path_rename`, `path_readlink`, `path_symlink`, `path_link` | WorkerVFS |
| poll | `poll_oneoff` | clock subscriptions: `Atomics.wait` on a private SAB for the timeout (full mode) / busy-wait fallback capped at 1 ms slices (degraded) ; fd subscriptions: always ready |
| proc | `proc_exit`, `proc_raise` (ENOSYS), `sched_yield` | throw `WASIExit` |
| sockets | `sock_*` | `ENOSYS` |

- Errno mapping from our Node error codes to WASI errno (`ENOENT → 44`, `EEXIST → 20`, `EISDIR → 31`, `ENOTDIR → 54`, `ENOTEMPTY → 55`, `EBADF → 8`, `EINVAL → 28`, `ELOOP → 32`, `EACCES → 2`, `ENOSPC → 51`).
- Preopens: default `{ '/': '/' }` plus any passed. Rights checks are permissive (all rights granted) but path escapes above a preopen are rejected (`ENOTCAPABLE` → 76).
- **Threads (`wasi-threads`)**: `thread-spawn(start_arg)` import → spawn a sibling **thread worker** (a plain Web Worker created by the Process Worker, not a NovaNode process) that instantiates the same `WebAssembly.Module` with the same shared `WebAssembly.Memory` and calls `wasi_thread_start(tid, start_arg)`. Thread workers get a WASI host bound to the parent's fd table via SAB-backed proxies (fd ops are forwarded to the parent with a per-thread SyncChannel slot).

## 5. napi-rs WASI loader (`src/polyfills/wasi/napi-loader.ts`)

Rolldown and Tailwind Oxide are built with **napi-rs**, whose `wasm32-wasi` packages contain: the `.wasm` file, a
Node entry (`*.wasi.cjs`, uses `node:wasi` + `node:worker_threads` + `@napi-rs/wasm-runtime`/emnapi) and a browser entry
(`*.wasi-browser.js`, uses `@napi-rs/wasm-runtime` + Web Workers).

### 5.1 Requirements
- `@napi-rs/wasm-runtime`, `@emnapi/core`, `@emnapi/runtime`, `@tybys/wasm-util` are installed as dependencies of the companion package (registry install) — we don't vendor them.
- Shared memory: `new WebAssembly.Memory({ initial, maximum, shared: true })` → needs cross-origin isolation.

### 5.2 Strategies (decide in spike S9.1)
| | Strategy A — Node entry | Strategy B — browser entry |
|---|---|---|
| Entry | `*.wasi.cjs` | `*.wasi-browser.js` |
| Needs | our `node:wasi` + `node:worker_threads` polyfills good enough for emnapi | nested Web Workers + an `fs` injected into `@napi-rs/wasm-runtime`'s WASI (`fs` option) backed by WorkerVFS |
| Pros | Exercises the same path Node uses; no special-casing per package | Fewer polyfill requirements; upstream tests run in browsers |
| Cons | `worker_threads` + `wasi` must be very complete | Need a resolver condition override per package; fs injection API may change |
| Default | **Try first** | Fallback if A fails on Rolldown or Oxide |

### 5.3 Module caching
`WasmModuleCache.getOrCompile(integrity, bytes)` → `WebAssembly.compile` once per version, stored in IDB (`WebAssembly.Module` is structured-cloneable in Chromium and Firefox) and shared with thread workers via `postMessage`.
Target: esbuild-wasm init < 150 ms warm; Oxide < 250 ms warm.

## 6. Vite dev server inside NovaNode (what must work)

| Vite feature | Depends on |
|---|---|
| `vite` bin start | `.bin/vite` symlink, shebang, ESM loader, `process.versions.node` ≥ 20.19 |
| `server.listen` | `http.createServer` + PortRegistry; `server.host` ignored; `strictPort` honoured |
| Port probing | `net.createServer().listen()` → `EADDRINUSE` semantics |
| File watching | chokidar (v3 in Vite 6/7 era) or Vite's own watcher over `fs.watch` (recursive) |
| Dependency pre-bundling | esbuild `context`/`rebuild` (Vite 7) or Rolldown (Vite 8), cache in `node_modules/.vite` |
| HMR | `ws` server via `upgrade` + VirtualWebSocket (11 §6) |
| React Fast Refresh | `@vitejs/plugin-react` (Babel or Oxc depending on version) |
| CSS / Tailwind | PostCSS, lightningcss, `@tailwindcss/vite` + Oxide |
| `import.meta.glob` | `fs.globSync` / tinyglobby over WorkerVFS |
| Keyboard shortcuts (`h + enter`) | raw-mode stdin |
| Printed URLs (`Local: http://localhost:5173/`) | the runtime prints the real preview URL after it (03 §5) |

Recommended template `vite.config.ts` additions: none required. Optional: `server: { watch: { usePolling: false } }`.

## 7. Production build & publish
`runtime.publish()` (FR-13): stop dev processes (`SIGTERM`, then `SIGKILL` after 2 s), `rm -rf dist node_modules/.vite`,
spawn `npm run build`, wait for exit 0, then zip `dist/` with `fflate` (streaming `Zip` + `ZipDeflate`, level 6) in a worker,
return `Blob`. Peak memory guard: if `memory-pressure` fires during build, abort with `ERR_MEMORY_BUDGET` and suggest raising the budget.

## 8. Tests
- esbuild: transform TSX, build multi-entry with plugins, context+rebuild on file change, metafile.
- rollup: build with node-resolve-like behaviour, write to dist, watch mode.
- WASI: run the official `wasi-testsuite` subset (fd, path, clock, random) in browser mode.
- Oxide: scan fixture project, add a new class in a new file, assert CSS updates within 300 ms.
- Vite 7 template E2E (M5 exit), Vite 8 template E2E (M7), `vite build` output byte-compare with real Node build (normalised hashes).
