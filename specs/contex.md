# 04 — Engineering Specification: Building Your Own Browser-Native Node.js Runtime (DeepThought-Style Engine From Scratch)

> **Status: earlier draft blueprint (reference only).** This is **not** `specs/04-EPICS-AND-STORIES.md`, even though its
> title says "04". Where it conflicts with the numbered specs, the numbered specs win, and `specs/05-ARCHITECTURE.md` wins over all of them.
> Known conflicts:
> - SharedVFS layout: §3.2 here is v1. Use **layout v2** from `specs/07-VFS-AND-SHARED-MEMORY.md` §3.
> - SyncChannel slot layout: §3.3 here is the old layout. Use `specs/07-VFS-AND-SHARED-MEMORY.md` §4.
> - File names: §2 here is the old layout. Use `specs/05-ARCHITECTURE.md` §3.
> - Message names: §3.4 here is a partial list. Use `specs/08-PROCESS-MODEL-AND-WORKER-PROTOCOL.md` §8.
> - Roadmap: §4 here is replaced by `BUILD-PLAN.md` and `specs/01-PROJECT-OVERVIEW.md` §7.
>
> The edge cases in §5 are still binding.

> **Goal:** A complete, implementation-ready technical blueprint for building a **browser-native Node.js runtime** (Option B) from scratch — capable of running `npm install`, `node`, `vite` (with Tailwind CSS v4 + HMR), virtual HTTP/WebSocket servers, and an interactive `xterm.js` POSIX shell **100% inside the browser** with zero backend containers.

---

## 1. System Architecture & Threading Model

A browser-native Node.js runtime is structured like a microkernel OS running across **three browser execution contexts**:

```mermaid
flowchart TB
    subgraph Main["1. Main Thread (Kernel & Host Coordinator)"]
        SDK["Runtime SDK<br/>(boot, fs, spawn, createTerminal)"]
        MV["MemoryVolume<br/>(Canonical In-Memory POSIX VFS)"]
        SVFS["SharedVFSController<br/>(64-256 MiB SharedArrayBuffer Mirror)"]
        Sync["SyncChannelController<br/>(Atomics.wait/notify RPC for execSync/spawnSync)"]
        PM["ProcessManager<br/>(PID Table, Worker Pool, IPC Router)"]
        RP["RequestProxy<br/>(Virtual Port -> PID HTTP/WS Dispatch)"]
        NPM["PackageManager<br/>(Registry Client, Semver, Tarball Extractor, WASM Seeder)"]
        Persist["Persistence Layer<br/>(OPFS Binary Snapshots + IndexedDB Tarball/WASM Cache)"]

        SDK --> MV
        MV <--> SVFS
        PM <--> Sync
        PM <--> RP
        NPM --> MV
        MV <--> Persist
    end

    subgraph Workers["2. Process Web Workers (__worker__.js — 1 Worker per Process/Thread)"]
        WVFS["WorkerVFS<br/>(SharedVFSReader + LazyFsClient + Local Write Overlay)"]
        SE["ScriptEngine<br/>(CJS/ESM Resolver, TS/JSX Stripper, VM Evaluator)"]
        Poly["50+ Node Stdlib Polyfills<br/>(fs, http, net, child_process, chokidar, esbuild-wasm, @rollup/browser, wasi)"]
        Shell["Bash / POSIX Shell Interpreter<br/>(Lexer, AST Parser, Pipes, Redirections, Builtins)"]
        WVFS --> SE --> Poly
        Shell --> SE
    end

    subgraph SW["3. Service Worker (/__runtime_sw__.js)"]
        Fetch["Fetch Interceptor<br/>(/__virtual__/{instanceId}/{port}/* + Path Claims)"]
        Ports["MessagePort Registry<br/>(Per-Tab Channel + Preview Client Routing)"]
        Fetch <--> Ports
    end

    subgraph Preview["4. Preview Iframe"]
        Guest["Running Guest App (Vite / React / Next)<br/>+ Injected Chrome/Error/HMR Bridge"]
    end

    PM <-->|"postMessage + Zero-Copy ArrayBuffers + MessagePorts"| Workers
    RP <-->|"MessagePort"| Ports
    Fetch <-->|"Intercepted HTTP Responses"| Guest
```

### Mandatory Browser Prerequisite: Cross-Origin Isolation
To unlock `SharedArrayBuffer` and `Atomics.wait()` inside Web Workers, the host HTML document serving your IDE **must** return:
```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
```
*(Use `credentialless` rather than `require-corp` so external images/CDNs don't break without CORP headers.)*

---

## 2. Recommended Repository & Package Layout

Build the engine as a standalone TypeScript library with two build outputs:
1. **Host SDK (`dist/index.mjs`)** — imported by your IDE frontend.
2. **Static Runtime Artifacts (`public/__worker__.js`, `public/__runtime_sw__.js`)** — served from your app's public root.

```text
browser-node-runtime/
├── src/
│   ├── index.ts                      # Public SDK: Runtime.boot(), fs, spawn, createTerminal
│   ├── vfs/
│   │   ├── memory-volume.ts          # Canonical POSIX in-memory filesystem + watchers
│   │   ├── binary-snapshot.ts        # Zero-copy ArrayBuffer snapshot encoder/decoder
│   │   └── opfs-cache.ts             # OPFS snapshot persistence + IDB tarball/WASM cache
│   ├── threading/
│   │   ├── shared-vfs.ts             # SharedArrayBuffer read-only mirror + compaction
│   │   ├── sync-channel.ts           # Lock-free Atomics.wait/notify RPC slots
│   │   ├── worker-protocol.ts        # Typed Main <-> Worker message protocol
│   │   ├── process-manager.ts        # PID lifecycle, worker pooling, HTTP dispatch
│   │   ├── vfs-bridge.ts             # Main -> Worker live mutation broadcast
│   │   ├── lazy-fs-client.ts         # On-demand MessagePort reads for excluded node_modules
│   │   └── process-worker-entry.ts   # Entry bundled into public/__worker__.js
│   ├── engine/
│   │   ├── script-engine.ts          # Module resolver (package.json exports), CJS/ESM runner
│   │   ├── module-transformer.ts     # ESM -> CJS / import.meta / TLA transforms
│   │   ├── strip-typescript.ts       # Fast TS type-stripping (blanking to preserve line numbers)
│   │   └── syntax-transforms.ts      # JSX/TSX detection & transform cache
│   ├── polyfills/                    # 50+ Node core + bundler/WASM shims
│   │   ├── fs.ts, path.ts, url.ts, events.ts, stream.ts, buffer.ts, process.ts, os.ts, util.ts
│   │   ├── http.ts, https.ts, net.ts, tls.ts, ws.ts, child_process.ts, worker_threads.ts
│   │   ├── crypto.ts, zlib.ts, chokidar.ts, readdirp.ts, vm.ts, module.ts, timers.ts
│   │   ├── esbuild.ts, rollup.ts, lightningcss.ts, wasi.ts, sqlite.ts
│   ├── packages/
│   │   ├── registry-client.ts        # registry.npmjs.org packument fetcher
│   │   ├── version-resolver.ts       # Semver range solver + lockfile/dedupe tree
│   │   ├── archive-extractor.ts      # Streaming gzip + tar extractor into MemoryVolume
│   │   ├── installer.ts              # Concurrent DependencyInstaller + bin shim generator
│   │   └── wasm-companions.ts        # Auto-seeder for lightningcss-wasm & oxide-wasm32-wasi
│   ├── network/
│   │   ├── request-proxy.ts          # Virtual port registry + HTTP/WS bridge
│   │   └── service-worker.ts         # Bundled into public/__runtime_sw__.js
│   └── shell/
│       ├── bash-parser.ts            # POSIX lexer & AST (pipes, &&, ||, ;, redirects, subshells)
│       ├── bash-expansion.ts         # $VAR, $(cmd), globs, quoting
│       ├── shell-interpreter.ts      # Pipeline executor
│       └── commands/                 # node, npm, ls, cat, cp, mv, rm, mkdir, grep, sed, env...
└── vite.lib.config.ts                # Builds ESM SDK + IIFE __worker__.js + __runtime_sw__.js
```

### Core Runtime Dependencies (npm)
- **AST & Transforms**: `acorn`, `acorn-jsx`, `resolve.exports` (Node `package.json` `exports`/`imports` resolution)
- **Compression & Crypto**: `pako` (gzip/deflate), `brotli`, `@noble/hashes` (pure-JS SHA/HMAC/MD5 for sync `crypto`)
- **WASM Tools (loaded on-demand from CDN or self-hosted)**: `esbuild-wasm`, `@rollup/browser`, `lightningcss-wasm`, `@tailwindcss/oxide-wasm32-wasi`, `wa-sqlite`
- **Terminal UI**: `@xterm/xterm`, `@xterm/addon-fit`

---

## 3. Subsystem Specifications (Exact Protocols & Data Structures)

### 3.1 Canonical VFS (`MemoryVolume`)
- **Data Model**: Tree/flat map of `VFSNode`:
  - `FileNode`: `{ kind: 'file', content: Uint8Array, mode, inode, atimeMs, mtimeMs, ctimeMs }`
  - `DirNode`: `{ kind: 'dir', children: Map<string, VFSNode>, mode, inode, mtimeMs }`
  - `SymlinkNode`: `{ kind: 'symlink', target: string, inode, mtimeMs }`
- **POSIX Semantics**: Normalize paths (`path.posix.resolve`), resolve symlinks with loop guard (max 40 hops → `ELOOP`), throw standard Node error objects (`err.code = 'ENOENT' | 'EEXIST' | 'EISDIR' | 'ENOTDIR' | 'ENOTEMPTY'`).
- **Watchers**: Maintain a prefix/path registry of `FileWatchHandle` listeners emitting `'change'` / `'rename'` events. Wire `chokidar` and `fs.watch` directly to these listeners so Vite HMR detects writes in <1 ms.

---

### 3.2 `SharedVFS`: Lock-Free `SharedArrayBuffer` Memory Layout
Workers need synchronous `fs.readFileSync()` and `fs.statSync()` at native speed without posting async messages to the main thread. Mirror `MemoryVolume` into a single `SharedArrayBuffer` (**64–256 MiB**):

```text
Offset 0..31        (32 bytes)   : HEADER (8 x Int32)
  [0] changeVersion              : Monotonic Int32 bumped on every write (optimistic read check)
  [1] entryCount                 : Allocated slots in table (0..65536)
  [2] dataUsed                   : Current write cursor in Data Region
  [3] writerLock                 : Spin/atomic lock (0 = free, 1 = writing)
  [4] wasteBytes                 : Orphaned bytes from overwrites/deletes (triggers compaction)
  [5..7] reserved

Offset 32..17825823 (17.8 MiB)   : ENTRY TABLE (MAX_ENTRIES = 65,536 x 272 bytes, 8-byte aligned)
  Per Entry (272 bytes):
    [0..3]     flags             : Bitmask (1 = ACTIVE, 2 = DIRECTORY, 4 = SYMLINK)
    [4..7]     contentOffset     : Byte offset into Data Region
    [8..11]    contentLength     : Byte length of file payload (or symlink target)
    [12..15]   mtimeSeconds      : Unix timestamp (seconds)
    [16..19]   pathHash          : FNV-1a 32-bit hash of normalized path (fast-reject filter)
    [20..267]  pathBytes         : Null-terminated UTF-8 path (max 248 bytes)
    [268..271] spare

Offset 17825824..END             : APPEND-ONLY DATA REGION
  Raw file bytes concatenated sequentially.
```

- **Read Path (Worker)**: Read `v1 = Atomics.load(header, 0)`, scan/hash-match entry, copy slice from Data Region, verify `Atomics.load(header, 0) === v1` (retry if writer mutated mid-read).
- **Compaction (Main Thread)**: Triggered automatically when `wasteBytes > 16 MiB` or inactive tombstones > 25% of `entryCount`. Packs active entries tightly from offset `DATA_OFFSET` and resets `wasteBytes = 0`.
- **Fallback (No SAB)**: If `SharedArrayBuffer` is unavailable, transfer a zero-copy `VFSBinarySnapshot` (`{ manifest: VFSSnapshotEntry[], data: ArrayBuffer, lazyDirNames: ['node_modules'] }`) on worker spawn and attach a `MessagePort` (`lazyFsPort`) for on-demand reads.

---

### 3.3 `SyncChannel`: Blocking `execSync` / `spawnSync` via `Atomics.wait()`
Node's `child_process.execSync()` and `spawnSync()` must block the calling Web Worker synchronously until the main thread finishes spawning and running the child process.

- **Buffer Layout**: `64` slots × `16 KiB` (`4096 Int32s` per slot) + lock-free free-list metadata at the tail (`~1.05 MiB` total):
  - Per Slot (`4096 Int32s`):
    - `[0]` `status` (`0 = PENDING`, `1 = COMPLETE`, `2 = ERROR`)
    - `[1]` `exitCode`
    - `[2]` `stdoutByteLength`
    - `[3..4095]` UTF-8 stdout payload (up to 16,372 bytes)
  - Tail Metadata: `FREE_HEAD` + `FREE_LIST[64]` + `GENERATIONS[64]`.
- **ABA-Safe Handle**: Pack `(generation << 16) | slot` into an opaque 32-bit `syncSlot` handle.
- **Execution Flow**:
  1. Worker pops a free slot via `Atomics.compareExchange` on `FREE_HEAD`, sets `status = PENDING`, posts `{ type: 'spawn-sync', syncSlot, command, args }` to main thread, and calls `Atomics.wait(int32, slot * 4096, PENDING)`.
  2. Main thread runs the child process, verifies `generationMatches`, writes `exitCode` + `stdout`, stores `status = COMPLETE`, and calls `Atomics.notify(int32, slot * 4096)`.
  3. Worker wakes up, reads result, increments `GENERATIONS[slot]`, and pushes `slot` back onto the free-list.

---

### 3.4 Process Manager & Typed Worker Protocol
- **Worker Pooling**: Keep 1–2 warm, pre-initialized `__worker__.js` workers in a pool so spawning `node` or `vite` takes <20 ms instead of cold-parsing a 1 MB worker script every time.
- **Lean Spawn Mode**: When transferring a `VFSBinarySnapshot` to a new worker, exclude `node_modules` (`lazyDirNames: ['node_modules']`) and pass a `lazyFsPort` (`MessagePort`). Only the files the process actually `require()`s or `stat()`s are pulled across (and cached locally in the worker), slashing spawn RAM and latency by 90%.
- **Key Message Types (`worker-protocol.ts`)**:
  - **Main → Worker**: `init`, `exec` (`filePath`, `args`, `cwd`, `env`, `isShell`, `persistent`, `isWorkerThread`), `stdin`, `signal` (`SIGINT`/`SIGTERM`), `resize` (`cols`/`rows`), `vfs-sync`, `vfs-invalidate`, `http-request` (`reqId`, `port`, `method`, `url`, `headers`, `body`), `ws-open`/`ws-message`/`ws-close`.
  - **Worker → Main**: `ready`, `stdout`, `stderr`, `exit`, `shell-done`, `vfs-write`, `server-listen` (`port`), `server-close` (`port`), `http-response-head`, `http-response-chunk`, `http-response-end`, `spawn-child`, `spawn-sync`.

---

### 3.5 `ScriptEngine`: Module Resolution, TypeScript Stripping & CJS/ESM Interop
This is the heart of running real npm packages (like Vite, PostCSS, Tailwind, React) inside a browser Web Worker.

1. **Resolution Algorithm (Node-compatible)**:
   - Builtin check (`node:fs`, `fs`, `esbuild`, `rollup`, `lightningcss`, etc.) → return polyfill from `builtins` map.
   - Relative/absolute paths (`./`, `../`, `/`) → try exact, `.js`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.jsx`, `.json`, `/index.*`.
   - Bare specifiers (`pkg`, `pkg/sub`) → walk up parent `/node_modules` directories, parse `package.json` `exports` (using `resolve.exports` with conditions `['node', 'import', 'require', 'default']`), fallback to `module`/`main`.
   - Maintain a `resolutionCache` invalidated on `vfs-sync` / `vfs-invalidate`.
2. **Fast TypeScript Stripping (`strip-typescript.ts`)**:
   - Strip type annotations, `interface`, `type`, `enum`, `as X`, `<T>` generics by **replacing removed characters with spaces** (preserving exact line & column numbers for stack traces without needing sourcemaps!).
3. **ESM → Executable JS Transform (`module-transformer.ts`)**:
   - Parse with `acorn` (+ `acorn-jsx` when JSX is detected).
   - Rewrite `import`/`export` statements into synchronous runtime calls (`__import(...)`, `__export(...)`) with live bindings (getters on `exports`), hoist function exports, rewrite `import.meta.url` (`file:///path/to/file.js`) & `import.meta.dirname` & `import.meta.resolve()`, and wrap `import()` dynamic imports to async `loadModule()`.
   - Cache transformed modules by `(path, mtime, contentHash)` in a worker-level transform cache so re-runs are instant.
4. **Execution Sandbox**:
   - Compile wrapped code via `new Function('require', 'module', 'exports', '__filename', '__dirname', 'process', 'Buffer', 'global', 'setTimeout', ..., code)` inside the Web Worker.
   - Track active handles/timers (`event-loop.ts`) so a non-server `node` script exits cleanly only when all timers, open servers, and promises drain (matching real Node exit semantics).

---

### 3.6 Critical Node.js & Bundler Polyfills
To run **Vite 7 + React + Tailwind CSS v4**, implement these polyfills first (prioritized by necessity):

| Priority | Polyfills | Implementation Strategy |
|---|---|---|
| **P0 (Boot)** | `fs`, `fs/promises`, `path`, `url`, `events`, `buffer`, `process`, `os`, `util`, `stream`, `string_decoder`, `timers`, `assert`, `querystring`, `module` | Pure TypeScript backed by `WorkerVFS` (`SharedVFSReader` + write-through IPC to main thread). |
| **P0 (Server)** | `http`, `https`, `net`, `ws` | Virtual sockets: `http.createServer().listen(port)` posts `server-listen` to Main Thread; incoming `http-request` messages construct `IncomingMessage` + `ServerResponse` streams; `ws.WebSocketServer` bridges Vite HMR over `MessagePort` / `BroadcastChannel`. |
| **P0 (Crypto/Zip)** | `crypto`, `zlib` | `@noble/hashes` for sync `createHash`/`createHmac`/`randomBytes`; `pako` + `brotli` for gzip/deflate/brotli. |
| **P0 (Watch)** | `chokidar`, `readdirp`, `fsevents` | Subscribe directly to `WorkerVFS` change events (no OS polling). |
| **P0 (Bundlers)** | `esbuild`, `rollup` | `esbuild` wraps `esbuild-wasm` with a virtual plugin redirecting all FS reads/writes to `WorkerVFS`; `rollup` wraps `@rollup/browser` + `acorn` and intercepts `bundle.write()` → `bundle.generate()` → VFS writes. |
| **P1 (CSS/WASM)** | `lightningcss`, `wasi`, `worker_threads`, `child_process` | `wasi` implements WASI Preview 1 syscalls (`fd_read`, `fd_write`, `path_open`, `path_filestat_get`, `environ_get`) backed by `SharedVFS` so `@tailwindcss/oxide-wasm32-wasi` and `lightningcss-wasm` execute natively. `worker_threads` spawns sibling `__worker__.js` workers. |
| **P2 (Extras)** | `sqlite`, `vm`, `perf_hooks`, `tty`, `readline`, `async_hooks`, `dns`, `tls` | `sqlite` wraps `wa-sqlite`; `vm` uses `new Function` with `Proxy` global scope; `tty` bridges `xterm.js` cols/rows. |

---

### 3.7 In-Browser `npm` Package Installer & WASM Seeder
1. **Metadata Fetch (`registry-client.ts`)**: `GET https://registry.npmjs.org/<pkg>` with `Accept: application/vnd.npm.install-v1+json` (abbreviated metadata — ~10× smaller than full packuments). Cache responses in IndexedDB.
2. **Dependency Resolution (`version-resolver.ts`)**: BFS/DFS semver solver building a hoisted flat `/node_modules` tree (nesting only on version conflicts), skipping `optionalDependencies` that fail platform checks.
3. **Streaming Tarball Extraction (`archive-extractor.ts`)**: Fetch `.tgz` tarballs with concurrency limit (e.g., 8–12 in flight), cache raw `.tgz` bytes in IndexedDB (`tarball-cache.ts`), decompress via `pako.ungzip` (or native `DecompressionStream('gzip')`), parse 512-byte USTAR tar headers, strip leading `package/`, write directly into `MemoryVolume`, and generate `.bin/` executable shims from `package.json#bin`.
4. **Native WASM Companion Seeder (`wasm-companions.ts`)**:
   - After `npm install`, inspect `/node_modules` for native-addon packages (`lightningcss`, `@tailwindcss/oxide`).
   - Automatically fetch their `wasm32` companion packages (`lightningcss-wasm`, `@tailwindcss/oxide-wasm32-wasi`) from `cdn.jsdelivr.net/npm`, cache the `.wasm` `WebAssembly.Module` in IndexedDB (`wasm-module-cache.ts`), and place their `.wasm` + JS glue files where the polyfills expect them.

---

### 3.8 Service Worker Virtual HTTP Router (`public/__runtime_sw__.js`)
1. **Registration**: Register `/__runtime_sw__.js` at scope `/` *before* mounting the preview iframe.
2. **Per-Tab `MessageChannel` Handshake**:
   - Main thread creates `const { port1, port2 } = new MessageChannel()`.
   - Posts `{ type: 'register-instance', instanceId, port: port2 }` (transferring `port2`) to `navigator.serviceWorker.controller`.
   - Service Worker stores `instancePorts.set(instanceId, port2)`.
3. **Request Interception (`fetch` event)**:
   - Match `/__virtual__/{instanceId}/{port}/{rest}` (and track `previewClients` by `event.clientId` + LRU `pathClaims` map so root-relative requests like `/@vite/client`, `/src/main.jsx`, `/assets/logo.png` from inside the preview iframe automatically route to the right `{instanceId, port}`!).
   - **Host Protection**: Maintain an allowlist/exclusion for the host app's own routes and host Vite dev origin so guest Vite on port `5173` never hijacks the host IDE's HMR!
   - Forward `{ reqId, port, method, url, headers, body }` over `port2` → Main Thread `RequestProxy` → Web Worker `http.Server`.
   - Stream response chunks back via `ReadableStream` into `new Response(stream, { status, headers })`.
   - **Preview Script Injection**: For `text/html` responses, inject your `<script>` chrome bridge (error capture, URL sync, DOM inspector) right before `</head>`.

---

### 3.9 POSIX Shell & `xterm.js` Terminal (`src/shell/`)
- **Parser (`bash-parser.ts`)**: Recursive-descent POSIX shell parser supporting pipelines (`|`), logical operators (`&&`, `||`, `;`), I/O redirections (`>`, `>>`, `2>&1`, `<`), quoting (`'...'`, `"..."`), env assignments (`FOO=bar cmd`), and subshells.
- **Builtins**: `cd`, `pwd`, `echo`, `export`, `unset`, `ls`, `cat`, `mkdir`, `rm`, `cp`, `mv`, `touch`, `grep`, `head`, `tail`, `clear`, `env`, `which`, `true`, `false`.
- **External Commands**:
  - `node <file>` → spawns a Process Worker executing `ScriptEngine`.
  - `npm install | run <script>` → invokes `DependencyInstaller` or runs `package.json#scripts[name]` through the shell interpreter.
  - Any binary in `/node_modules/.bin/<cmd>` (e.g. `vite`, `tsc`) → resolves target JS file and executes via `ScriptEngine`.
- **Terminal Bridge**: Connect `xterm.onData` → line editor / raw PTY stdin → `ProcessHandle.write(data)`, and pipe worker `stdout`/`stderr` → `xterm.write(...)`.

---

## 4. Phased Build Roadmap (How to Implement Without Getting Stuck)

Build and test each milestone in strict order — each phase produces a verifiable working artifact:

| Phase | Milestone | Verification Test ("Done When...") |
|---|---|---|
| **Phase 1** | `MemoryVolume` + `SharedVFS` + `SyncChannel` | Unit tests pass for POSIX ops, `SharedVFS` reads/compaction, and `Atomics.wait` round-trip in a Web Worker. |
| **Phase 2** | `ScriptEngine` + Core P0 Polyfills (`fs`, `path`, `process`, `events`, `stream`, `buffer`, `crypto`, `zlib`) | A Web Worker runs a multi-file CJS + ESM + TypeScript script from `MemoryVolume` and outputs to console. |
| **Phase 3** | Virtual `http` + `RequestProxy` + Service Worker (`/__runtime_sw__.js`) | A Node `http.createServer` script running inside a Web Worker serves `Hello World` to an `<iframe>` at `/__virtual__/demo/3000/`. |
| **Phase 4** | In-Browser `npm` Installer + OPFS/IDB Caches | `installer.install(['react', 'react-dom', 'vite', '@vitejs/plugin-react'])` downloads, extracts, and persists `/node_modules` in <5s (and <500ms from cache). |
| **Phase 5** | `esbuild-wasm` + `@rollup/browser` + `chokidar` + `ws` + WASI (`lightningcss-wasm`, `@tailwindcss/oxide-wasm32-wasi`) | Running `vite` inside a Web Worker boots a **React 19 + Tailwind CSS v4** app in the preview iframe with live HMR on file edits. |
| **Phase 6** | POSIX Shell + `xterm.js` + In-Browser Production Publish (`esbuild` + `fflate`) | Users can type `npm install` and `npm run dev` in `xterm.js`, and click Publish to bundle & zip `/dist` in-browser. |

---

## 5. Hard-Won Edge Cases to Design For Early

1. **Multi-Tab Service Worker Collisions**: Always key virtual URLs by a per-tab `instanceId` (`/__virtual__/{instanceId}/{port}/...`) and isolate `MessagePort`s per tab; otherwise opening two projects in two browser tabs will hijack each other's preview requests.
2. **React Version Mismatch Crash**: If an AI or user installs a package that pulls a conflicting `react` / `react-dom` version, React throws invalid hook call errors. Enforce exact version pinning (`react === react-dom`) and wipe `.vite` pre-bundle cache whenever `package.json` changes.
3. **Tailwind v4 Cache Invalidation**: When multiple JSX files and CSS files are written at once, always re-touch `.css` entrypoints *last* (updating `mtime`) so `@tailwindcss/vite` scans all newly created JSX classes.
4. **Worker Memory Leaks**: Always terminate old dev-server workers and clear `/dist` + `.vite` before running a production `esbuild`/`vite build` inside the browser tab so Chromium doesn't OOM-kill the tab.
5. **Safari / Non-COOP Fallback**: Always keep the `VFSBinarySnapshot` + `lazyFsPort` fallback path working alongside `SharedVFS` so environments without `SharedArrayBuffer` degrade gracefully instead of crashing on boot.
