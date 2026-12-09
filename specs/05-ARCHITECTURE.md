# 05 — Architecture

**Style:** micro-kernel in the browser — one *kernel* on the main thread, one Web Worker per process, a Service Worker as the network edge.
**Language:** TypeScript 5 (strict) · **Outputs:** ESM SDK + IIFE `__worker__.js` + IIFE `__runtime_sw__.js` · **Status:** Draft 1.0

This file is the **source of truth for names**. Subsystem details live in 07–14.

---

## 1. Architectural drivers

| Driver | Consequence |
|---|---|
| Node code calls sync APIs (`fs.readFileSync`, `execSync`) constantly | Shared memory (`SharedArrayBuffer`) + `Atomics.wait` in workers; a read-only FS mirror workers can read without messaging. |
| Browser main thread must stay responsive | Kernel does bookkeeping only; all user code, transforms and WASM run in workers. |
| One writer avoids distributed consistency bugs | MemoryVolume on the main thread is the single writer; workers send `vfs-write` and wait for an ack. |
| Ports don't exist in browsers | Virtual ports + Service Worker routing + MessagePorts. |
| Untrusted npm code | Separate preview origin; workers have no host secrets; strict protocol validation. |
| Memory-constrained phones | Lean spawn (exclude `node_modules`), lazy reads, compaction, budgets, caches on disk (OPFS/IDB) not RAM. |
| Safari/no-isolation | Every shared-memory feature has a message-passing fallback or a clean "unavailable" error. |
| Ecosystem churn (Vite 7 → 8) | Bundler support is a plugin layer (`polyfills/bundlers/*`) with a version matrix. |

## 2. Execution contexts and layers

```mermaid
flowchart TB
  subgraph Host["Host origin — main thread (Kernel)"]
    SDK["Runtime (SDK facade)"]
    MV["MemoryVolume (single writer)"]
    SVC["SharedVFSController"]
    SCC["SyncChannelController"]
    PM["ProcessManager + WorkerPool"]
    PR["PortRegistry + RequestProxy"]
    PKG["PackageManager"]
    PST["Persistence (OPFS SnapshotStore, IDB caches)"]
    LOG["Logger + Diagnostics"]
    SDK --> MV & PM & PKG & PR
    MV --> SVC
    MV <--> PST
    PM <--> SCC
    PM <--> PR
  end
  subgraph W["Process Workers (__worker__.js), one per process"]
    WK["WorkerKernel (bootstrap)"]
    WVFS["WorkerVFS = SharedVFSReader + LazyFsClient + Overlay"]
    SE["ScriptEngine (resolver, transformer, evaluator, EventLoopTracker)"]
    PF["Polyfills (node:* + bundlers + wasi)"]
    SH["ShellInterpreter (when command is sh)"]
    WK --> WVFS --> SE --> PF
    WK --> SH --> SE
  end
  subgraph SW["Runtime SW (/__runtime_sw__.js)"]
    RT["VirtualRouter (/__virtual__/{id}/{port}/*)"]
    CT["ClientTracker (preview clientId → id,port)"]
    IP["InstancePorts (MessagePort per tab)"]
  end
  subgraph PV["Preview origin — iframe"]
    GA["Guest app + preview bridge"]
  end
  PM <-->|postMessage, transferables, MessagePorts| W
  SVC -. SharedArrayBuffer .- WVFS
  SCC -. SharedArrayBuffer .- WK
  PR <-->|MessagePort| IP
  GA -->|fetch| RT
  RT --> IP
  GA <-->|postMessage bridge| SDK
```

### Layer rules
1. **Kernel never evaluates guest code.** No `eval`, `new Function` or dynamic `import()` of VFS content on the main thread.
2. **Workers never touch the DOM** or host storage; they talk only through the protocol (08).
3. **Single writer:** every mutation is a `VfsOp` applied by MemoryVolume, then mirrored to SharedVFS and broadcast as `vfs-sync`.
4. **Protocol is typed and validated** on both ends with generated validators (zod-free, hand-rolled guards for speed).
5. **Subsystems depend downwards only:** `sdk → kernel → vfs/threading → shared/`. `engine` and `polyfills` are worker-only. `shell` depends on `engine`. Enforced by `eslint-plugin-boundaries`.

## 3. Directory structure

```text
novanode/
├── package.json                 # name: novanode, exports: "." (SDK), "./worker", "./sw", "./themes"
├── tsconfig.base.json
├── vite.lib.config.ts           # builds three outputs (06 §4)
├── src/
│   ├── index.ts                 # public SDK exports: Runtime, NovaError, types
│   ├── sdk/
│   │   ├── runtime.ts           # class Runtime (boot, dispose, spawn, on, previewUrl, publish, diagnostics)
│   │   ├── fs-api.ts            # runtime.fs facade
│   │   ├── npm-api.ts           # runtime.npm facade
│   │   ├── process-handle.ts    # ProcessHandle (streams, exit, kill, resize)
│   │   ├── events.ts            # typed emitter
│   │   └── features.ts          # detectFeatures(): sharedMemory, wasmThreads, opfs, serviceWorker…
│   ├── shared/                  # code used by kernel, worker and SW
│   │   ├── errors.ts            # NovaError, error catalogue, Node error factories (ENOENT…)
│   │   ├── protocol.ts          # message type unions + guards (08)
│   │   ├── path.ts              # posix path (no Node dependency)
│   │   ├── encoding.ts          # utf8 encode/decode helpers, base64
│   │   ├── hash.ts              # fnv1a32, sha256 (WebCrypto async) 
│   │   ├── constants.ts         # limits: MAX_ENTRIES, SLOT_BYTES, DEFAULT_BUDGET_MB…
│   │   └── logger.ts            # ring-buffer logger
│   ├── vfs/
│   │   ├── memory-volume.ts     # MemoryVolume (07 §2)
│   │   ├── nodes.ts             # FileNode, DirNode, SymlinkNode, Inode allocator
│   │   ├── watchers.ts          # WatchRegistry
│   │   ├── fd-table.ts          # per-process FdTable (kernel side)
│   │   ├── binary-snapshot.ts   # encodeSnapshot / decodeSnapshot (07 §5)
│   │   └── tree.ts              # mount(tree) / export(tree) helpers
│   ├── threading/
│   │   ├── shared-vfs.ts        # SharedVFSController (mirror policy, promotion, compaction)
│   │   ├── shared-vfs-image.ts  # VfsImage: writer primitives for one SharedVFS buffer
│   │   ├── shared-vfs-layout.ts # layout v2 offsets, header words, entry flags, index probe
│   │   ├── shared-vfs-reader.ts # SharedVFSReader (worker)
│   │   ├── path-resolve.ts      # worker-side path walk (symlinks, .., ENOTDIR, ELOOP)
│   │   ├── worker-vfs.ts        # WorkerVFS: overlay → SharedVFS/snapshot → LazyFsClient (worker)
│   │   ├── snapshot-view.ts     # SnapshotView: degraded worker's local snapshot (worker)
│   │   ├── sync-channel.ts      # SyncChannel layout + SyncChannelController (kernel, 07 §4)
│   │   ├── sync-channel-client.ts # SyncChannelClient (worker; blocks with Atomics.wait)
│   │   ├── process-control.ts   # ProcessControl SAB (05 §4.2)
│   │   ├── process-manager.ts   # ProcessManager (08)
│   │   ├── process-types.ts     # ProcessRecord, SpawnOptions, ProcessStdinQueue, CrashReport builder
│   │   ├── command-resolver.ts  # resolveCommand order (08 §3) + default process env (08 §1)
│   │   ├── kernel-pipe.ts       # KernelPipe (64 KiB backpressure, 08 §4) + process Web Streams
│   │   ├── worker-pool.ts       # WorkerPool (warm single-use workers, 08 §2)
│   │   ├── vfs-bridge.ts        # VfsBridge: mirror + vfs-sync / vfs-remap; VFS sync-call handlers
│   │   ├── lazy-fs.ts           # LazyFsServer (kernel) + LazyFsClient (worker)
│   │   ├── worker-kernel.ts     # WorkerKernel bootstrap + message router (worker, 08 §9)
│   │   ├── worker-stdio.ts      # StdioBatcher (4 ms / 32 KiB) + setupGlobals skeleton (worker)
│   │   └── worker-entry.ts      # export-free IIFE entry → bundled as public/__worker__.js
│   ├── engine/
│   │   ├── script-engine.ts     # ScriptEngine (09): registry, require, compile (wrapper on line 1)
│   │   ├── esm-linker.ts        # ESM link/evaluate, TLA graphs, require(esm), import(), CJS interop
│   │   ├── module-record.ts     # ModuleRecord (09 §2), namespaces, toFileUrl
│   │   ├── builtins.ts          # BuiltinRegistry + Phase 5 core builtins (module, process, path, url, timers)
│   │   ├── resolver.ts          # ModuleResolver (+ resolver-constants.ts)
│   │   ├── source-pipeline.ts   # decode → TS strip → JSX → ESM/CJS transform → TransformCache
│   │   ├── module-transformer.ts# ESM→runtime transform (+ scope-analysis.ts, text-edits.ts)
│   │   ├── cjs-lexer.ts         # CommonJS named-export detection (cjs-module-lexer heuristics)
│   │   ├── strip-typescript.ts  # TypeScriptStripper (+ ts-strip-base.ts, ts-tokenizer.ts, ts-types.ts, ts-declarations.ts)
│   │   ├── jsx.ts               # JSX transform (classic + automatic)
│   │   ├── transform-cache.ts   # TransformCache (memory + IDB)
│   │   ├── event-loop.ts        # EventLoopTracker (ref/unref handles, Node timers)
│   │   ├── stack-traces.ts      # Node-style uncaught output, frame parsing, captureStackTrace shim
│   │   ├── node-cli.ts          # `node` argv parsing (FR-5.9)
│   │   └── node-runtime.ts      # runNode: CLI → engine → loop → exit semantics (08 §10)
│   ├── polyfills/
│   │   ├── index.ts             # builtin registry: name → lazy factory
│   │   ├── node/                # fs.ts, fs-promises.ts, path.ts, events.ts, buffer.ts, process.ts, stream/,
│   │   │                        # http.ts, https.ts, net.ts, crypto.ts, zlib.ts, child_process.ts,
│   │   │                        # worker_threads.ts, os.ts, util.ts, url.ts, timers.ts, tty.ts, readline.ts,
│   │   │                        # module.ts, vm.ts, assert.ts, querystring.ts, string_decoder.ts, dns.ts,
│   │   │                        # perf_hooks.ts, async_hooks.ts, v8.ts, constants.ts
│   │   ├── packages/            # chokidar.ts, readdirp.ts, fsevents.ts, ws.ts
│   │   ├── bundlers/            # esbuild.ts, rollup.ts, rolldown.ts, lightningcss.ts, tailwind-oxide.ts
│   │   └── wasi/                # wasi-host.ts, wasi-threads.ts, napi-loader.ts
│   ├── network/
│   │   ├── port-registry.ts     # PortRegistry
│   │   ├── request-proxy.ts     # RequestProxy (11)
│   │   ├── ws-bridge.ts         # WebSocketBridge
│   │   ├── preview-bridge.ts    # script injected into HTML (built to a string)
│   │   ├── relay.ts             # → public/preview/__nn_relay__.html (inline script)
│   │   ├── virtual-websocket.ts # VirtualWebSocket used by the bridge (11 §6)
│   │   └── service-worker.ts    # → public/__runtime_sw__.js
│   ├── packages/
│   │   ├── registry-client.ts   # RegistryClient (12)
│   │   ├── semver.ts            # wrapper over 'semver' subset
│   │   ├── version-resolver.ts  # VersionResolver → InstallPlan
│   │   ├── tree-builder.ts      # hoisting + conflict nesting
│   │   ├── lockfile.ts          # package-lock v3 read/write
│   │   ├── archive-extractor.ts # gzip + tar → MemoryVolume
│   │   ├── installer.ts         # DependencyInstaller (job state machine)
│   │   ├── bin-shims.ts         # BinShimGenerator
│   │   ├── wasm-companions.ts   # WasmCompanionSeeder + companion map
│   │   └── npm-cli.ts           # `npm` command implementation (runs in worker)
│   ├── persistence/
│   │   ├── snapshot-store.ts    # OPFS SnapshotStore
│   │   ├── idb.ts               # tiny IndexedDB wrapper
│   │   ├── tarball-cache.ts     # TarballCache
│   │   ├── metadata-cache.ts    # MetadataCache
│   │   └── wasm-module-cache.ts # WasmModuleCache
│   └── shell/
│       ├── lexer.ts  parser.ts  ast.ts  expansion.ts  glob.ts
│       ├── interpreter.ts       # ShellInterpreter
│       ├── line-editor.ts       # LineEditor (readline-like, history, completion)
│       ├── terminal-bridge.ts   # TerminalBridge (xterm.js ↔ ProcessHandle) — runs on main thread
│       └── commands/            # one file per command: ls.ts, cat.ts, grep.ts, sed.ts, …
├── public/                      # build output
│   ├── host/__worker__.js       # → host origin public root
│   └── preview/                 # → preview origin public root
│       ├── __nn_relay__.html    # registers the SW, relays the MessagePort (11 §3)
│       └── __runtime_sw__.js
├── examples/
│   ├── ide-shell/               # reference host app (03 §3)
│   ├── templates/react-vite-tailwind/
│   └── registry-proxy/          # Cloudflare Worker + Laravel variant (06 §7)
├── tests/                       # see 15
│   ├── unit/  browser/  e2e/  compat/  fixtures/
├── CLAUDE.md                    # agent context file (read first)
├── BUILD-PLAN.md                # phased build plan + progress tracker
├── 00-README.md                 # spec pack map + glossary
├── specs/                       # 01-PROJECT-OVERVIEW.md … 16-SECURITY-THREAT-MODEL.md, contex.md (old draft)
└── docs/                        # VERSIONS.md, adr/, errors/, docs site (VitePress)
```

## 4. Core data structures

### 4.1 VFS (07 for full detail)

```ts
type Inode = number;
interface BaseNode { inode: Inode; mode: number; uid: 1000; gid: 1000; atimeMs: number; mtimeMs: number; ctimeMs: number; birthtimeMs: number; nlink: number; }
interface FileNode extends BaseNode { kind: 'file'; content: Uint8Array; }
interface DirNode extends BaseNode { kind: 'dir'; children: Map<string, VFSNode>; }
interface SymlinkNode extends BaseNode { kind: 'symlink'; target: string; }
type VFSNode = FileNode | DirNode | SymlinkNode;

type VfsOp =
  | { op: 'write'; path: string; data: Uint8Array; mode?: number; flag?: 'w' | 'a' | 'wx' }
  | { op: 'mkdir'; path: string; recursive: boolean; mode?: number }
  | { op: 'rm'; path: string; recursive: boolean; force: boolean }
  | { op: 'rmdir'; path: string }
  | { op: 'rename'; from: string; to: string }
  | { op: 'symlink'; target: string; path: string }
  | { op: 'link'; existing: string; path: string }
  | { op: 'chmod'; path: string; mode: number }
  | { op: 'utimes'; path: string; atimeMs: number; mtimeMs: number }
  | { op: 'truncate'; path: string; len: number };
```

### 4.2 Shared buffers

| Buffer | Size | Layout | Owner (writer) |
|---|---|---|---|
| `SharedVFS` | 64–256 MiB (default 128) | Layout v2: 64-byte header · hash index (131,072 slots) · entry table (65,536 × 272 B) · append-only data region (07 §3) | Kernel |
| `SyncChannel` | 64 slots × 16 KiB + tail metadata (~1.05 MiB) | per-slot status/exitCode/length/payload; free-list; generations | Kernel writes results; worker writes requests |
| `ProcessControl` | 4 KiB per process | `[0] interruptFlag`, `[1] stdinReady`, `[2] cols`, `[3] rows` | Kernel |

### 4.3 Process table

```ts
interface ProcessRecord {
  pid: number; ppid: number; pgid: number;
  command: string; args: string[]; cwd: string; env: Record<string, string>;
  status: ProcessStatus; exitCode: number | null; signal: string | null;
  worker: Worker; startedAt: number; ports: Set<number>; children: Set<number>;
  isShell: boolean; persistent: boolean; isWorkerThread: boolean;
  control: Int32Array; // view on ProcessControl
}
type ProcessStatus = 'spawning' | 'running' | 'exiting' | 'exited' | 'killed' | 'crashed';
```

### 4.4 Persistent stores

| Store | Technology | Key | Value | Eviction |
|---|---|---|---|---|
| `SnapshotStore` | OPFS file `/{instanceId}/project.nnsnap` | instance | binary snapshot (no `node_modules`) | manual |
| `MetadataCache` | IDB `nn-meta` | package name | abbreviated packument + `fetchedAt` | TTL 10 min, LRU 50 MiB |
| `TarballCache` | IDB `nn-tarballs` | `integrity` | raw `.tgz` bytes | LRU, 1 GiB default |
| `WasmModuleCache` | IDB `nn-wasm` | `url#sha256` | `WebAssembly.Module` (structured-clone) | LRU 300 MiB |
| `TransformCache` | IDB `nn-transform` | `path|mtime|hash|ver` | transformed code + map | LRU 100 MiB |
| `ShellHistory` | IDB `nn-shell` | instance | last 1,000 lines | rolling |

## 5. Key flows

### 5.1 Boot
```mermaid
sequenceDiagram
  participant H as Host app
  participant R as Runtime (kernel)
  participant SW as Runtime SW
  participant P as WorkerPool
  H->>R: Runtime.boot(opts)
  R->>R: detectFeatures() → isolated?
  R->>R: create hidden relay iframe (previewOrigin/__nn_relay__.html)
  Note over R,SW: relay registers /__runtime_sw__.js on the preview origin (11 §3.1)
  R->>SW: attach {instanceId, port2} via relay → register-instance
  R->>R: MemoryVolume restore (snapshot | files) + SharedVFS init
  R->>P: prewarm 2 workers (init: SAB handles, config)
  P-->>R: ready ×2
  R-->>H: Runtime (state ready | degraded)
```

### 5.2 `require('fs').readFileSync` in a worker (full mode)
Worker → `SharedVFSReader.read(path)`: load version → FNV hash lookup → copy bytes → recheck version → return. **No message.** Overlay is checked first for files the process wrote but whose ack hasn't propagated.

### 5.3 `fs.writeFileSync` in a worker
Worker → SyncChannel request `vfs-write` → `Atomics.wait` → kernel applies `VfsOp` to MemoryVolume → SharedVFS updated → result in slot → `Atomics.notify` → worker resumes. Kernel then broadcasts `vfs-sync {paths, version}` to other workers (they drop resolution/transform cache entries).

### 5.4 HTTP request from the preview
```mermaid
sequenceDiagram
  participant I as Preview iframe
  participant SW as Runtime SW
  participant K as Kernel RequestProxy
  participant W as Worker (http.Server)
  I->>SW: GET /__virtual__/a1b2/5173/src/App.tsx
  SW->>K: proxy-request {reqId, port, method, url, headers, body?} via MessagePort
  K->>W: http-request (reqId…) 
  W-->>K: http-response-head {status, headers}
  W-->>K: http-response-chunk ×n
  W-->>K: http-response-end
  K-->>SW: same frames
  SW-->>I: new Response(ReadableStream)
```

### 5.5 npm install
`npm` runs as a process (worker) for CLI UX, but network + extraction happen in the kernel's `DependencyInstaller` (so caches and the single writer are respected). The worker sends `npm-install` request; kernel streams `install-progress` back. See 12.

## 6. State machines

### 6.1 Runtime
| From | Event | To | Guard / side effect |
|---|---|---|---|
| idle | `boot()` | booting | — |
| booting | init OK, `crossOriginIsolated` | ready | features.sharedMemory = true |
| booting | init OK, not isolated | degraded | features computed; warning logged |
| booting | fatal (SW register fail, worker load fail) | failed | `error` event with cause |
| ready / degraded | `dispose()` | disposed | kill all, unregister instance |

### 6.2 Process
| From | Event | To | Side effect |
|---|---|---|---|
| spawning | worker posts `ready` + exec started | running | `process-start` |
| running | script finished & loop empty, or `process.exit(n)` | exiting | flush stdio |
| exiting | flush done | exited | close ports, kill non-detached children, `process-exit {code}` |
| running | `kill(SIGKILL)` or SIGTERM unhandled after 2 s | killed | `worker.terminate()`, code 128+n |
| spawning / running | `worker.onerror` / OOM | crashed | crash report, code 1, pool refilled |

### 6.3 Install job
`queued → resolving → fetching → extracting → linking → seeding → done`; any non-terminal → `failed` (error) or `cancelled` (user abort). Only one install job runs per runtime; others queue.

## 7. Extension points

| Point | API | Example |
|---|---|---|
| Builtin override | `boot({ builtins: { 'node:sqlite': url } })` | ship `wa-sqlite` backed `node:sqlite` |
| Package polyfill | `boot({ packagePolyfills: { sharp: url } })` | replace `sharp` with a canvas-based shim |
| WASM companion map | `boot({ wasmCompanions: { pkg: companion } })` | add new native → wasm mappings |
| Shell command | `runtime.shell.register('deploy', moduleUrl)` | host-specific command |
| Egress proxy | `boot({ egressProxy: 'https://proxy.example.com/?url=' })` | let guest `fetch` call CORS-less APIs |
| Request hook | `runtime.on('preview-request', fn)` | analytics, auth headers for preview |

Polyfill modules loaded from URLs are evaluated **in workers only**.

## 8. Integration architecture

| External | Used for | Security note |
|---|---|---|
| `registry.npmjs.org` (or proxy) | metadata + tarballs | integrity check (sha512) on every tarball |
| `cdn.jsdelivr.net/npm` (or self-hosted) | WASM tool binaries | pinned versions + sha256 in `wasm-manifest.json` |
| Host app | files, commands, UI | host is trusted; guest is not |
| Preview origin | serves only the iframe shell page + SW | no cookies of the host origin |

## 9. Security architecture (detail in 16)

| Concern | Control |
|---|---|
| Guest code reaching host data | Guest runs in workers (no DOM/cookies); preview on separate origin; host never passes tokens into env unless the integrator explicitly does. |
| Malicious message spoofing | Kernel accepts messages only from workers it created; SW accepts `register-instance` only from same-origin window clients; preview bridge messages are origin-checked. |
| Prototype pollution in protocol | Messages parsed into fresh objects with own-property checks; `__proto__` keys rejected. |
| Supply chain | Lifecycle scripts off by default; integrity verified; known-bad package deny-list hook. |
| Resource exhaustion | Process, port, fd, memory and request-body limits; infinite-loop guard via `SIGKILL` (terminate). |
| Cache poisoning | Caches keyed by integrity / sha256, verified on read. |
| SW scope hijack | All runtime paths under `/__virtual__/`; host routes excluded; SW version pinning and `skipWaiting` only on matching build hash. |

## 10. Performance and memory strategy

- **Worker pool:** keep 2 warm workers; parse `__worker__.js` once per worker; transfer config, not code.
- **Lean spawn:** snapshot excludes `node_modules`; LazyFsClient fetches files on first `stat/read`, caches in the worker.
- **SharedVFS hot set:** `node_modules` files are mirrored into SharedVFS only after first access by any process (keeps buffer small); project files always mirrored.
- **Transform cache** in memory (per worker) + IDB (shared across reloads).
- **Chunking:** kernel work over 8 ms is split with `scheduler.yield()` / `setTimeout(0)`.
- **Zero-copy:** `postMessage` transfers `ArrayBuffer`s for snapshots and HTTP bodies.
- **Budgets:** MemoryVolume byte counter; `memory-pressure` at 80 %; caches live in IDB, not RAM.

## 11. Environment matrix

| Concern | Chromium (isolated) | Firefox (isolated) | Safari / iOS (degraded) | Any browser, no COOP/COEP |
|---|---|---|---|---|
| `SharedArrayBuffer` | ✅ | ✅ | ⚠ only with `require-corp`, test per version | ❌ |
| Sync FS reads | SharedVFS | SharedVFS | local snapshot + overlay | local snapshot + overlay |
| `execSync` / `spawnSync` | ✅ | ✅ | ❌ `ERR_SYNC_UNAVAILABLE` | ❌ |
| Tailwind v4 Oxide (WASI threads) | ✅ | ✅ | ❌ (Tailwind v3/PostCSS path suggested) | ❌ |
| esbuild-wasm | ✅ | ✅ | ✅ | ✅ |
| Service Worker routing | ✅ | ✅ | ✅ | ✅ |
| OPFS | ✅ | ✅ | ✅ | ✅ |

## 12. Future-proofing
- **Language runtimes:** the same Process Worker model can host Python (Pyodide) or PHP (php-wasm) as new command types.
- **Multi-tab sharing:** a `SharedWorker`-based kernel could let tabs share one runtime (post-v1).
- **Collaboration:** host apps can sync MemoryVolume ops (`VfsOp`) over CRDT/WebSocket.
- **Native Rolldown dev mode / full-bundle mode** in Vite: tracked in 13's version matrix.

## 13. Testing architecture
Unit (Vitest node), browser-mode unit (Vitest browser, Chromium + Firefox), E2E (Playwright, 3 engines), compatibility suite (curated npm packages), performance benchmarks (CI on a throttled profile). See 15.
