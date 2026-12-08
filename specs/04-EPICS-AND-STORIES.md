# 04 — Epics & User Stories (Functional + Technical)

Work plan for NovaNode v1.0. Every story maps to FRs in `02-PRD.md` and names the real classes/files from
`05-ARCHITECTURE.md` and the subsystem specs 07–14.

## 0. Conventions

**Story format:** ID `S{epic}.{n}` · Priority (P0/P1/P2) · Points (Fibonacci 1, 2, 3, 5, 8, 13) · Dependencies ·
user story · numbered acceptance criteria (each becomes an automated test) · technical spec.

**Definition of Ready:** FRs linked; dependencies done or mocked; fixture data identified; test file path named.
**Definition of Done:** code + TSDoc; acceptance tests green in Chromium **and** Firefox (and WebKit where the story says degraded mode); no new lint/boundary violations; bundle size within NFR-8; diagnostics/log lines added; docs page updated if public API changed.

**Personas used in scenarios**

| Persona | Who | Device / context |
|---|---|---|
| **Samboy** | Integrator building an AI app builder on NovaNode | Windows laptop, Chrome, Laravel + Next.js background |
| **Amina Bello** | 200-level student in Kano learning React | Tecno Android phone, 4 GB RAM, Chrome, often on 3G/4G |
| **Tunde Okafor** | Frontend developer in Lagos | MacBook, uses Safari and Chrome |
| **BuilderBot** | The AI agent inside Samboy's product | Drives the SDK: writes files, runs commands, reads errors |
| **Musa** | NovaNode maintainer | Fixes bugs, reads diagnostics |

## Epic summary

| # | Epic | Stories | Points | Milestone |
|---|---|---|---|---|
| E1 | Platform foundation & tooling | 5 | 21 | M0 |
| E2 | MemoryVolume (virtual filesystem core) | 5 | 29 | M1 |
| E3 | SharedVFS & SyncChannel (shared memory) | 5 | 31 | M1 |
| E4 | Process manager & worker protocol | 6 | 34 | M2 |
| E5 | Script engine | 6 | 42 | M2 |
| E6 | Core Node polyfills | 6 | 38 | M2 |
| E7 | Virtual networking & Service Worker | 7 | 45 | M3 |
| E8 | Package manager | 7 | 42 | M4 |
| E9 | Bundlers, WASM & WASI (Vite + Tailwind) | 7 | 65 | M5 |
| E10 | Shell & terminal | 6 | 39 | M6 |
| E11 | Persistence & Host SDK | 5 | 23 | M3–M6 |
| E12 | Preview, publish & diagnostics | 5 | 24 | M6 |
| E13 | Security, performance & release hardening | 6 | 42 | M7 |
| **Total** | | **76** | **475** | |

---

# E1 — Platform foundation & tooling
**Goal:** a repo where three artifacts build, tests run in real browsers, and the dev servers serve two isolated origins.
**Real-world scenario:** Musa clones the repo on a fresh laptop, runs `npm ci && npm run dev`, opens `https://host.localtest.me:5443`, and the console prints `crossOriginIsolated: true` and the build hash of all three artifacts.

### S1.1 — Scaffold the library and three build outputs
**Priority** P0 · **Points** 5 · **Depends on** —
**Story:** As a maintainer, I want one command to build the SDK, the worker and the service worker, so that every change produces deployable artifacts.
**Acceptance criteria**
1. Given a clean checkout, when `npm run build` runs, then `dist/index.mjs`, `dist/public/host/__worker__.js`, `dist/public/preview/__runtime_sw__.js` and `dist/public/preview/__nn_relay__.html` exist.
2. Each artifact contains the same `__NN_BUILD__` hash string.
3. `dist/index.d.ts` exports `Runtime`, `NovaError` and all public types.
4. The build fails if any `src/sdk` file imports from `src/engine` or `src/polyfills` (boundary rule).
**Technical spec**
- Code: `vite.lib.config.ts` (lib mode, ESM), `scripts/build-artifacts.mjs` (IIFE builds via Vite `build.lib.formats: ['iife']` per entry), `tsconfig.types.json`.
- Lint: `eslint-plugin-boundaries` elements `sdk`, `kernel`, `vfs`, `threading`, `engine`, `polyfills`, `network`, `packages`, `shell`, `shared` with rules from 05 §2.
- Tests: `tests/unit/build/artifacts.test.ts` checks files + hash.

### S1.2 — Two-origin HTTPS dev servers with isolation headers
**Priority** P0 · **Points** 3 · **Depends on** S1.1
**Story:** As a maintainer, I want local host and preview origins with the right headers, so that I develop against production-like isolation.
**Acceptance criteria**
1. Given `npm run dev`, when I open the host URL, then `self.crossOriginIsolated === true` in Chrome and Firefox.
2. The preview origin serves the relay and SW with `Cache-Control: no-cache` and `Cross-Origin-Resource-Policy: cross-origin`.
3. Subdomain URLs `https://a1b2-5173.preview.localtest.me:5444/` reach the preview server.
**Technical spec**
- Code: `scripts/dev-servers.mjs`, Vite plugin `nn-isolation` (06 §5), mkcert certs in `.certs/` (git-ignored).
- Tests: `tests/e2e/isolation.spec.ts` asserts `crossOriginIsolated` and headers via `page.request`.

### S1.3 — Test harness: unit, browser-mode, E2E
**Priority** P0 · **Points** 5 · **Depends on** S1.1
**Story:** As a maintainer, I want unit tests in Node and real browsers plus Playwright E2E, so that browser-only features are tested for real.
**Acceptance criteria**
1. `npm test` runs Node unit tests; `npm run test:browser` runs the same Vitest config in Chromium and Firefox headless.
2. A sample browser test can create a `SharedArrayBuffer` and use `Atomics.wait` inside a worker.
3. `npm run test:e2e` runs Playwright against the two dev origins in Chromium, Firefox and WebKit.
4. CI workflow (06 §9) runs unit and browser tests on pull requests and E2E on `main` (15 §7).
**Technical spec**
- Code: `vitest.config.ts` `test.projects` (Vitest 4 removed `vitest.workspace.ts`) with projects `unit`, `browser` and `browser-degraded` (`@vitest/browser`, provider `playwright`, headers via `server.headers`).
- Fixtures: `tests/fixtures/registry/` static server (Git LFS).
- Tests: `tests/browser/harness/atomics.browser.test.ts`.

### S1.4 — Shared foundations: errors, logger, path, protocol guards
**Priority** P0 · **Points** 5 · **Depends on** S1.1
**Story:** As a developer, I want shared error, logging, path and protocol utilities, so that all subsystems speak the same language.
**Acceptance criteria**
1. `NovaError` serialises to `NovaErrorJSON` (03 §1.3) and back without loss.
2. Node error factories produce `err.code`, `errno`, `syscall`, `path` identical in shape to Node's (e.g. `ENOENT: no such file or directory, open '/x'`).
3. `posix.resolve/normalize/relative/join/dirname/basename/extname` match Node outputs for 200 table cases.
4. `npm run gen:guards` generates `isKernelToWorker`/`isWorkerToKernel` from `protocol.ts`; a message with a `__proto__` key is rejected.
5. Logger keeps the last 5,000 entries and supports levels.
**Technical spec**
- Code: `src/shared/errors.ts`, `logger.ts`, `path.ts` (port of Node `lib/path.js` posix), `protocol.ts`, `scripts/gen-guards.ts`.
- Tests: `tests/unit/shared/*.test.ts`; path cases generated from real Node in CI.

### S1.5 — Feature detection and runtime modes
**Priority** P0 · **Points** 3 · **Depends on** S1.4
**Story:** As an integrator, I want the runtime to tell me which features this browser supports, so that I can show honest UI.
**Acceptance criteria**
1. `detectFeatures()` returns `{ sharedMemory, atomicsWait, wasmThreads, opfs, opfsSyncHandle, serviceWorker, compressionStreams, moduleWorkers }` as booleans.
2. Given a page without COOP/COEP, when detecting, then `sharedMemory === false` and the derived mode is `degraded`.
3. `wasmThreads` is true only if a shared `WebAssembly.Memory` can be created.
**Technical spec**
- Code: `src/sdk/features.ts`; probe each feature inside try/catch, `wasmThreads` via `new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })`.
- Tests: browser test with and without isolation headers (two test pages).

# E2 — MemoryVolume (virtual filesystem core)
**Goal:** a correct, fast POSIX-like filesystem on the main thread with watchers, fds, budgets and snapshots.
**Real-world scenario:** BuilderBot writes 40 files for a new React project in one batch through `runtime.fs`. The file tree updates once, Vite (later) sees every file, and a write that would exceed Amina's 512 MiB budget fails with `ENOSPC` and a hint instead of crashing her phone's tab.

### S2.1 — Nodes, path lookup and symlinks
**Priority** P0 · **Points** 8 · **Depends on** S1.4
**Story:** As the kernel, I want files, directories and symlinks with Node-accurate lookup, so that every package sees a real-looking disk.
**Acceptance criteria**
1. Given `/a/link → /x/y`, when resolving `/a/link/../z`, then the result is `/x/z`.
2. A symlink cycle throws `ELOOP` after 40 hops.
3. Looking up `/file.txt/child` throws `ENOTDIR`.
4. Paths over 4,096 bytes or segments over 255 bytes throw `ENAMETOOLONG`; NUL bytes throw `ERR_INVALID_ARG_VALUE`.
5. The initial tree from 07 §2.3 exists after construction.
**Technical spec**
- Data: `FileNode`, `DirNode`, `SymlinkNode` (05 §4.1), inode allocator starting at 2.
- Code: `src/vfs/nodes.ts`, `MemoryVolume.lookup()` private walker in `memory-volume.ts`.
- Tests: `tests/unit/vfs/lookup.test.ts` table-driven.

### S2.2 — Mutating operations via `apply(VfsOp)`
**Priority** P0 · **Points** 8 · **Depends on** S2.1
**Story:** As the kernel, I want one mutation entry point with Linux semantics, so that all writers behave identically.
**Acceptance criteria**
1. Every op/error pair in 07 §2.4 behaves as specified (e.g. `rmdir` on non-empty → `ENOTEMPTY`; `rename` dir into own subtree → `EINVAL`).
2. `applyBatch` is atomic: if op 3 of 5 fails, the volume is unchanged and `seq` does not advance.
3. Two writes in the same millisecond produce strictly increasing `mtimeMs`.
4. Each successful op increments `seq` by one and emits an `op` event.
**Technical spec**
- Code: `MemoryVolume.apply/applyBatch`; batch uses an undo log (list of inverse ops) rather than copying the tree.
- Clock: monotonic `max(Date.now(), last + 1)`.
- Tests: `tests/unit/vfs/ops.test.ts` (expected values generated from real Node `fs` in CI).

### S2.3 — Watchers
**Priority** P0 · **Points** 5 · **Depends on** S2.2
**Story:** As a dev-server author, I want `change`/`rename` events for files and recursive directories, so that HMR reacts instantly.
**Acceptance criteria**
1. Given a recursive watch on `/project/src`, when `/project/src/a/b.ts` is written, then one `change` event arrives within 5 ms.
2. Creating or deleting a file emits `rename` for that path; `rename(a,b)` emits `rename` for both.
3. Events for the same path within one tick are coalesced into one.
4. Unsubscribing stops delivery immediately.
**Technical spec**
- Code: `src/vfs/watchers.ts` (`WatchRegistry`), indexed by directory; ancestor walk per op.
- Tests: `tests/unit/vfs/watchers.test.ts`.

### S2.4 — Budgets, usage and memory-pressure
**Priority** P0 · **Points** 3 · **Depends on** S2.2
**Story:** As Amina on a low-RAM phone, I want the runtime to refuse oversized writes politely, so that my tab doesn't crash.
**Acceptance criteria**
1. Given `budgetBytes = 10 MiB`, when a write would exceed it, then `ENOSPC` is thrown with hint from `ERR_MEMORY_BUDGET` and no partial write occurs.
2. Crossing 80 % emits exactly one `memory-pressure` event until usage drops below 70 %.
3. `usage()` reports bytes, files, dirs, symlinks accurately after deletes.
**Technical spec**
- Code: byte counter in `MemoryVolume`; hysteresis flag.
- Tests: `tests/unit/vfs/budget.test.ts`.

### S2.5 — Binary snapshots and tree mount/export
**Priority** P0 · **Points** 5 · **Depends on** S2.2
**Story:** As an integrator, I want to save and restore whole projects quickly, so that projects survive reloads and new workers start fast.
**Acceptance criteria**
1. `toSnapshot()` → `fromSnapshot()` round-trips content, modes, mtimes and symlinks exactly.
2. `exclude: ['node_modules']` omits those subtrees and lists them in `lazyDirNames`.
3. A 50 MB project snapshot encodes in < 300 ms on desktop Chrome.
4. `runtime.fs.mount(tree)` accepts the WebContainers-style tree shape; `export('/project')` returns the same shape.
**Technical spec**
- Code: `src/vfs/binary-snapshot.ts` (format in 07 §5), `src/vfs/tree.ts`; decoded file contents are `subarray` views (copy-on-write on first write).
- Tests: `tests/unit/vfs/snapshot.test.ts`, perf test in browser project.

# E3 — SharedVFS & SyncChannel (shared memory)
**Goal:** workers read files synchronously at memory speed and can block on kernel calls safely.
**Real-world scenario:** Vite calls `fs.readFileSync` thousands of times while starting up. On Samboy's laptop none of those reads sends a message; a `fs.writeFileSync` from a Vite plugin blocks only that worker for under a millisecond.

### S3.1 — SharedVFS layout v2 writer
**Priority** P0 · **Points** 8 · **Depends on** S2.2
**Story:** As the kernel, I want every MemoryVolume change mirrored into a shared buffer, so that workers see the filesystem without messaging.
**Acceptance criteria**
1. After any op, the entry for each affected path has correct flags, size, mode, inode and `mtimeMs`.
2. Directory entries list children in the `name\ttype\n` format.
3. `SEQ` is odd only while mirroring and even otherwise; `VOLUME_SEQ` equals `volume.seq` after mirroring.
4. Paths longer than 236 bytes are stored with `LONG_PATH`.
**Technical spec**
- Data: layout in 07 §3 (header 64 B, index 131,072 slots, entries 65,536 × 272 B, data region).
- Code: `src/threading/shared-vfs.ts` (`SharedVFSController.mirror(op)`), FNV-1a 32 in `src/shared/hash.ts`.
- Tests: `tests/browser/threading/shared-vfs-writer.browser.test.ts`.

### S3.2 — SharedVFSReader with seqlock consistency
**Priority** P0 · **Points** 5 · **Depends on** S3.1
**Story:** As a process, I want synchronous `stat`/`read`/`readdir` from shared memory, so that Node code runs at native speed.
**Acceptance criteria**
1. In a worker, `reader.readFile('/project/a.txt')` returns the bytes written by the kernel without any `postMessage`.
2. Torture test (1 writer, 8 readers, 100k ops) shows zero torn reads (checksums match).
3. A missing path returns `ENOENT` only after checking the worker overlay and lazy dirs.
**Technical spec**
- Code: `src/threading/shared-vfs-reader.ts` (algorithm 07 §3.2), overlay map in `WorkerVFS`.
- Tests: `tests/browser/threading/seqlock-torture.browser.test.ts`.

### S3.3 — Compaction without blocking readers
**Priority** P0 · **Points** 5 · **Depends on** S3.2
**Story:** As a long-running dev session, I want wasted space reclaimed automatically, so that the buffer never fills up.
**Acceptance criteria**
1. Compaction triggers when waste > 16 MiB or tombstones > 25 %.
2. Readers active during compaction never see `ENOENT` for live files.
3. No single kernel task exceeds 8 ms during compaction; workers switch to the new SAB after `vfs-remap`.
4. When DATA is still full after compaction, least-recently-read `node_modules` contents are marked `LAZY`.
**Technical spec**
- Code: `SharedVFSController.compact()` builds into a second SAB in chunks; `vfs-remap` message; LRU stamps array.
- Tests: `tests/browser/threading/compaction.browser.test.ts`.

### S3.4 — SyncChannel blocking RPC
**Priority** P0 · **Points** 8 · **Depends on** S1.3
**Story:** As a worker, I want to block until the kernel answers, so that `writeFileSync` and `execSync` work.
**Acceptance criteria**
1. 64 workers calling concurrently all get correct results.
2. A 10 MiB result is delivered in chunks transparently.
3. A stale handle (old generation) is ignored by the kernel.
4. Pool exhaustion waits up to 5 s then throws `EAGAIN`.
5. The kernel never calls `Atomics.wait` (lint rule on kernel files).
**Technical spec**
- Data: 64 × 16 KiB slots + tail (07 §4.1); tagged free-list head.
- Code: `src/threading/sync-channel.ts` (`SyncChannelController`, `SyncChannelClient`).
- Tests: `tests/browser/threading/sync-channel.browser.test.ts`.

### S3.5 — Lazy filesystem and degraded-mode snapshot path
**Priority** P0 · **Points** 5 · **Depends on** S2.5, S3.2
**Story:** As Tunde on Safari, I want the runtime to work without shared memory, so that I can still run scripts.
**Acceptance criteria**
1. In degraded mode a worker receives a snapshot (transferred) and reads project files synchronously from it.
2. Reading a file under `node_modules` asynchronously goes through `LazyFsClient` and is cached in the worker.
3. A synchronous read of a not-yet-loaded lazy file throws `ERR_SYNC_UNAVAILABLE` naming the path.
4. In full mode, a lazy request promotes the file into SharedVFS for all workers.
**Technical spec**
- Code: `src/threading/lazy-fs.ts` (`LazyFsServer`, `LazyFsClient`), `WorkerVFS` composition.
- Tests: WebKit browser project + Chromium with isolation disabled.

# E4 — Process manager & worker protocol
**Goal:** processes with PIDs, stdio, signals, exit codes, children and a validated protocol.
**Real-world scenario:** Amina runs `node server.js`, presses Ctrl-C, and sees `^C` and exit code 130; a script with `while(true){}` is killed after 3 s when she presses Ctrl-C because SIGINT can't be handled.

### S4.1 — WorkerKernel bootstrap and WorkerPool
**Priority** P0 · **Points** 5 · **Depends on** S1.4, S3.4
**Story:** As the kernel, I want warm, single-use workers, so that spawning is fast and processes never share state.
**Acceptance criteria**
1. After boot, 2 workers are warm (`ready` received).
2. `acquire()` with a warm worker returns in < 5 ms; spawn-to-first-instruction ≤ 50 ms (FR-4.6).
3. A worker is terminated after its process exits and the pool refills in the background.
4. On `memory-pressure`, the pool shrinks to 0 until pressure clears.
**Technical spec**
- Code: `src/threading/worker-pool.ts`, `src/threading/worker-entry.ts` (`init` handling, `preloadP0`).
- Tests: `tests/browser/threading/worker-pool.browser.test.ts` with timing assertions (generous in CI).

### S4.2 — ProcessManager spawn, stdio and exit
**Priority** P0 · **Points** 8 · **Depends on** S4.1
**Story:** As an integrator, I want `runtime.spawn()` to return a handle with streams and an exit promise, so that I can run and observe programs.
**Acceptance criteria**
1. `spawn('node', ['-e', 'console.log(1)'])` yields stdout `1\n` and `exit` resolves `0`.
2. PIDs start at 100 and increase; `ppid` of SDK spawns is 1.
3. Unknown command exits 127 with `sh: foo: command not found` on stderr.
4. More than 32 concurrent processes → `ERR_PROCESS_LIMIT` (`EAGAIN`).
5. stdout batching sends at most one frame per 4 ms or 32 KiB.
**Technical spec**
- Data: `ProcessRecord` (05 §4.3).
- Code: `src/threading/process-manager.ts` (`spawn`, `resolveCommand`), `src/sdk/process-handle.ts`.
- Protocol: `exec`, `started`, `stdout`, `stderr`, `exit` (08 §8).
- Tests: `tests/browser/process/spawn.browser.test.ts`.

### S4.3 — Signals and kill semantics
**Priority** P0 · **Points** 5 · **Depends on** S4.2
**Story:** As Amina, I want Ctrl-C to stop programs, including stuck ones, so that I'm never trapped.
**Acceptance criteria**
1. SIGINT with no listener → exit 130; with a listener → listener runs and process continues.
2. SIGKILL terminates within 100 ms, exit 137, status `killed`.
3. A busy loop receiving SIGINT is SIGKILLed after 3 s by the terminal escalation.
4. SIGINT interrupts a blocking `execSync` via `interruptFlag`.
**Technical spec**
- Code: `ProcessManager.kill(pid, signal, { escalateAfterMs })`, `ProcessControl` SAB (05 §4.2).
- Tests: `tests/browser/process/signals.browser.test.ts`.

### S4.4 — child_process (async + sync) and process trees
**Priority** P0 · **Points** 8 · **Depends on** S4.2, S3.4
**Story:** As a tool like Vite or npm-run-all, I want to spawn child processes, so that real CLIs work.
**Acceptance criteria**
1. `spawn`, `exec`, `execFile`, `fork` (with IPC) work per 08 §6.
2. `execSync('node -p 1+1')` returns `'2\n'` in full mode; throws `ERR_SYNC_UNAVAILABLE` in degraded mode.
3. Killing a parent kills its non-detached children; `detached + unref` children survive.
4. `stdio: 'inherit'` forwards child output to the parent's streams in order.
**Technical spec**
- Code: `src/polyfills/node/child_process.ts`; kernel handlers for `spawn-child`, `child-*`, `sync-call spawn-sync`.
- Tests: `tests/browser/process/child-process.browser.test.ts`.

### S4.5 — Protocol validation and crash handling
**Priority** P0 · **Points** 3 · **Depends on** S4.2
**Story:** As Musa, I want bad messages rejected and crashes reported, so that the kernel never goes down with a guest.
**Acceptance criteria**
1. A message with a mismatched `pid` kills the sending worker and logs `protocol-violation`.
2. A fuzz test of 10,000 random messages doesn't crash the kernel.
3. A worker `onerror` produces status `crashed`, exit 1, and a crash report with the last 200 log lines (FR-14.3).
**Technical spec**
- Code: guards from S1.4 applied in `ProcessManager.onWorkerMessage`; `CrashReport` in `src/shared/logger.ts`.
- Tests: `tests/browser/process/protocol-fuzz.browser.test.ts`.

### S4.6 — worker_threads support
**Priority** P1 · **Points** 5 · **Depends on** S4.4
**Story:** As a package that uses worker threads (e.g. WASI threads, piscina), I want `new Worker()` to work, so that parallel code runs.
**Acceptance criteria**
1. `new Worker(file, { workerData })` runs `file` with `isMainThread === false` and `workerData` intact.
2. `parentPort.postMessage` round-trips including a `SharedArrayBuffer` (full mode).
3. Terminating the parent process terminates its threads.
**Technical spec**
- Code: `src/polyfills/node/worker_threads.ts`; kernel `spawn-thread` handler (08 §7).
- Tests: `tests/browser/process/worker-threads.browser.test.ts`.

# E5 — Script engine
**Goal:** run real npm packages: Node resolution, CJS, ESM, TypeScript, JSX, top-level await and correct exit behaviour.
**Real-world scenario:** BuilderBot writes `server.ts` (TypeScript, ESM, imports `express` and a local `./routes/index.ts`). Amina runs `node server.ts`; it starts, and when it throws, the stack trace points to `routes/index.ts:14:9` — the exact line in her file.

### S5.1 — ModuleResolver (Node algorithm + exports/imports)
**Priority** P0 · **Points** 8 · **Depends on** S3.2
**Story:** As a package, I want imports resolved exactly as Node does, so that I load the right files.
**Acceptance criteria**
1. All fixture cases in 09 §3.2 resolve to the same path real Node 22 returns (generated expectations).
2. A subpath not in `exports` throws `ERR_PACKAGE_PATH_NOT_EXPORTED`.
3. Resolution cache entries for `/project/src` are dropped after a `vfs-sync` touching that prefix.
4. Polyfilled packages (`esbuild`, `rollup`…) resolve to polyfills only when the real package exists in `node_modules`.
**Technical spec**
- Code: `src/engine/resolver.ts` (`ModuleResolver`), `resolve.exports` for `exports`/`imports`, `pkgJsonCache`.
- Tests: `tests/unit/engine/resolver.test.ts` + `tests/fixtures/resolution/*`.

### S5.2 — CommonJS loader and module registry
**Priority** P0 · **Points** 5 · **Depends on** S5.1
**Story:** As a CJS package, I want `require`, `module.exports` and `require.cache`, so that the majority of npm works.
**Acceptance criteria**
1. Circular `require` returns the partially-filled `exports` like Node.
2. `require.resolve`, `require.resolve.paths`, `require.cache` deletion and `module.children` work.
3. JSON files load as parsed objects; invalid JSON reports the file path.
4. Error stacks show the real file path via `//# sourceURL`.
**Technical spec**
- Data: `ModuleRecord` (09 §2).
- Code: `src/engine/script-engine.ts` (`loadCjs`), wrapper parameters per 09 §4.5.
- Tests: `tests/browser/engine/cjs.browser.test.ts`.

### S5.3 — ESM transform with live bindings, import.meta and TLA
**Priority** P0 · **Points** 13 · **Depends on** S5.2
**Story:** As an ESM package, I want static/dynamic imports and top-level await, so that modern packages like Vite run.
**Acceptance criteria**
1. Live bindings: an exporter changing `export let count` is visible to importers.
2. Circular ESM imports evaluate in spec order (fixtures from Node's test suite).
3. `import.meta.url`, `.dirname`, `.filename`, `.resolve()` return correct values.
4. A module with top-level await delays its importers until settled; `require()` of it throws `ERR_REQUIRE_ASYNC_MODULE`.
5. `require(esm)` of a sync ESM graph returns its namespace.
6. CJS named exports detected by lexer heuristics are importable (`import { x } from 'cjs-pkg'`).
7. Line numbers in stack traces are identical to the source.
**Technical spec**
- Code: `src/engine/module-transformer.ts` (acorn + scope analysis + text edits), runtime helpers `__import/__export/__exportStar/__dynamicImport`.
- Tests: `tests/unit/engine/transform.test.ts` (golden), `tests/browser/engine/esm.browser.test.ts`.

### S5.4 — TypeScript stripping and JSX
**Priority** P0 · **Points** 8 · **Depends on** S5.3
**Story:** As a TypeScript user, I want `.ts/.tsx` to run directly, so that I don't need a build step.
**Acceptance criteria**
1. Golden files: stripped output has identical line count and every runtime token at the same line/column.
2. `enum`, `namespace`, parameter properties and `import x = require()` are transformed correctly.
3. Decorators fall back to `esbuild-wasm` with source maps and still run.
4. `.tsx` files using the automatic JSX runtime render via `react/jsx-runtime`.
**Technical spec**
- Code: `src/engine/strip-typescript.ts` (`TypeScriptStripper`, token state machine), `src/engine/jsx.ts`.
- Tests: `tests/unit/engine/strip-ts/*.golden.ts`.

### S5.5 — TransformCache (memory + IndexedDB)
**Priority** P0 · **Points** 3 · **Depends on** S5.3
**Story:** As Samboy's users, I want repeat runs to be instant, so that restarting Vite doesn't re-transform everything.
**Acceptance criteria**
1. Second run of the same file performs zero transforms (counter in diagnostics).
2. Changing a file's content or mtime invalidates only that entry.
3. Bumping `TRANSFORMER_VERSION` invalidates all entries.
**Technical spec**
- Code: `src/engine/transform-cache.ts`, IDB store `nn-transform` (LRU 100 MiB).
- Tests: `tests/browser/engine/transform-cache.browser.test.ts`.

### S5.6 — EventLoopTracker and Node exit semantics
**Priority** P0 · **Points** 5 · **Depends on** S5.2
**Story:** As a script author, I want my process to exit exactly when Node would, so that CLIs don't hang or quit early.
**Acceptance criteria**
1. A script with only a `setTimeout(…, 100)` exits after ~100 ms with code 0.
2. An open `http.Server` keeps the process alive; `server.unref()` lets it exit.
3. `beforeExit` can schedule more work; `process.exit(3)` skips `beforeExit` and exits 3.
4. Uncaught exceptions and unhandled rejections print Node-style output and exit 1.
**Technical spec**
- Code: `src/engine/event-loop.ts` (ref counting table 09 §6), `src/engine/stack-traces.ts`.
- Tests: `tests/browser/engine/exit.browser.test.ts`.

# E6 — Core Node polyfills
**Goal:** the P0 built-in modules behave like Node 22.
**Real-world scenario:** Samboy's AI generates an Express API that uses `fs/promises`, `path`, `crypto.randomUUID`, `zlib` compression middleware and `dotenv`. It runs unchanged in NovaNode.

### S6.1 — process, buffer, events, timers, util, console
**Priority** P0 · **Points** 8 · **Depends on** S5.2
**Story:** As any Node program, I want the core globals and utilities, so that basic scripts run.
**Acceptance criteria**
1. `process` members in 10 §3 return the specified values (`version 'v22.12.0'`, `platform 'linux'`, `arch 'x64'`).
2. `process.nextTick` callbacks run before promise callbacks (ordering fixture).
3. Ported Node tests for `events` and `buffer` pass (≥ 95 % of selected cases).
4. `util.inspect` output matches Node for 100 sample values.
5. Browser globals `window`, `document`, `self` are `undefined` in guest code.
**Technical spec**
- Code: `src/polyfills/node/{process,buffer,events,timers,util,console}.ts`; vendored libs in `src/polyfills/vendor/`.
- Tests: `tests/browser/polyfills/core.browser.test.ts` + ported suites.

### S6.2 — fs and fs/promises over WorkerVFS
**Priority** P0 · **Points** 13 · **Depends on** S3.2, S3.4, S6.1
**Story:** As any Node program, I want the full `fs` API, so that file-heavy tools (Vite, TypeScript, ESLint) work.
**Acceptance criteria**
1. Sync, callback and promise variants exist for every function listed in 10 §4; callbacks never fire synchronously.
2. `createReadStream`/`createWriteStream` handle `start/end/highWaterMark` and append.
3. `fs.watch` delivers kernel events; `watchFile` polls with ≥ 100 ms interval.
4. `/dev/null`, `/dev/urandom` and `/proc/self/cwd` behave as specified.
5. Errors carry Node codes and messages (`ENOENT: no such file or directory, open '/x'`).
**Technical spec**
- Code: `src/polyfills/node/fs.ts`, `fs-promises.ts`, `WorkerVFS` facade; writes via SyncChannel `vfs-op`.
- Tests: ported Node `test-fs-*` subset + table tests reused from S2.2.

### S6.3 — path, url, querystring, string_decoder, assert, os, module, tty
**Priority** P0 · **Points** 5 · **Depends on** S6.1
**Story:** As any Node program, I want the small utility modules, so that common imports never fail.
**Acceptance criteria**
1. `url.fileURLToPath`/`pathToFileURL` round-trip; legacy `url.parse` matches Node for 50 cases.
2. `os` values per 10 §2 (homedir, tmpdir, EOL, cpus length = `hardwareConcurrency`).
3. `module.createRequire(import.meta.url)` works; `builtinModules` lists all registry names.
4. `tty.isatty(1)` is true only for terminal processes.
**Technical spec**
- Code: `src/polyfills/node/{path,url,querystring,string_decoder,assert,os,module,tty}.ts`.
- Tests: `tests/browser/polyfills/utils.browser.test.ts`.

### S6.4 — stream family
**Priority** P0 · **Points** 5 · **Depends on** S6.1
**Story:** As a streaming library, I want Node streams and web stream interop, so that HTTP bodies and file pipes work.
**Acceptance criteria**
1. `pipeline` with backpressure moves 50 MiB without exceeding 2× highWaterMark in memory.
2. `Readable.fromWeb/toWeb` interop works with browser `ReadableStream`.
3. `stream/promises.finished` and `pipeline` reject on errors.
**Technical spec**
- Code: vendored `readable-stream` v4 wrapped in `src/polyfills/node/stream/`.
- Tests: `tests/browser/polyfills/stream.browser.test.ts`.

### S6.5 — crypto and zlib
**Priority** P0 · **Points** 5 · **Depends on** S6.1
**Story:** As an auth or compression library, I want sync hashing, HMAC, random and gzip, so that JWT and compression middleware work.
**Acceptance criteria**
1. `createHash` digests for md5/sha1/sha256/sha512 match Node test vectors (hex and base64).
2. `createHmac`, `pbkdf2Sync`, `scryptSync`, `randomUUID`, `timingSafeEqual` match Node behaviour.
3. `gzipSync`/`gunzipSync` round-trip; `createGzip` stream output decompresses with real gzip.
4. `brotliDecompressSync` decodes fixtures; unsupported ciphers throw `ERR_NOT_SUPPORTED_IN_BROWSER`.
**Technical spec**
- Code: `src/polyfills/node/crypto.ts` (`@noble/hashes`, `@noble/ciphers`), `zlib.ts` (`pako`, `brotli`, `CompressionStream`).
- Tests: Node test vectors in `tests/fixtures/crypto/`.

### S6.6 — Unsupported-API reporting and stubs
**Priority** P0 · **Points** 2 · **Depends on** S6.1
**Story:** As BuilderBot, I want precise errors for impossible APIs, so that I can rewrite code instead of guessing.
**Acceptance criteria**
1. `require('cluster').fork()` throws `ERR_NOT_SUPPORTED_IN_BROWSER` with `details.api = 'cluster.fork'`.
2. `require('foo:bar')` throws `ERR_UNKNOWN_BUILTIN_MODULE`.
3. Loading a `.node` addon throws `ERR_NATIVE_ADDON` with an alternative hint when one is known.
**Technical spec**
- Code: stub factory in `src/polyfills/index.ts`; hint table shared with 12 §9.
- Tests: `tests/browser/polyfills/unsupported.browser.test.ts`.

# E7 — Virtual networking & Service Worker
**Goal:** guest servers are reachable from a preview iframe on a separate origin, with streaming and WebSockets.
**Real-world scenario:** Tunde opens two tabs, each running a Vite app on port 5173. Each preview shows its own app; editing one never reloads the other.

### S7.1 — http/https/net server polyfills and PortRegistry
**Priority** P0 · **Points** 8 · **Depends on** S6.4, S4.2
**Story:** As a server framework, I want `http.createServer().listen()` to work, so that Express/Vite can serve requests.
**Acceptance criteria**
1. `listen(3000)` emits `server-ready { port: 3000, url }`; a second listener on 3000 gets `EADDRINUSE`.
2. `listen(0)` assigns the first free port ≥ 3000; `server.address().port` reports it.
3. `IncomingMessage`/`ServerResponse` support the members in 10 §5.1, including chunked streaming.
4. Process exit closes its ports and emits `server-close`.
**Technical spec**
- Code: `src/polyfills/node/{http,https,net}.ts`, `src/network/port-registry.ts`.
- Tests: `tests/browser/network/http-server.browser.test.ts` (in-kernel requests, no SW).

### S7.2 — Relay iframe, Service Worker registration and instance ports
**Priority** P0 · **Points** 8 · **Depends on** S1.2
**Story:** As an integrator, I want the preview origin wired to my tab automatically at boot, so that previews just work.
**Acceptance criteria**
1. Boot creates the hidden relay; SW registers on the preview origin; `register-instance` acknowledged within 2 s.
2. The relay rejects `attach` from origins not in `ALLOWED_HOST_ORIGINS`.
3. After forcing SW restart, the next preview request triggers `need-port` and succeeds within 3 s.
4. Mismatched build hash between kernel and SW triggers SW update and reload of the relay.
**Technical spec**
- Code: `src/network/relay.ts`, `src/network/service-worker.ts` (`instancePorts`, recovery), `Runtime.boot` step (05 §5.1).
- Tests: `tests/e2e/relay.spec.ts`.

### S7.3 — RequestProxy and streaming responses (path mode)
**Priority** P0 · **Points** 8 · **Depends on** S7.1, S7.2
**Story:** As Amina, I want my server's pages to show in the preview, so that I can see my app.
**Acceptance criteria**
1. M3 exit test: `node server.js` with Hello World is visible at `previewUrl(3000)`.
2. A 50 MiB streamed response arrives intact; a 10 MiB POST body reaches the server.
3. Nothing listening → 502 page; no response head in 30 s → 504.
4. Root-relative requests from the preview (`/style.css`) route via client tracking.
5. SW-synthesised responses include COEP/CORP headers (11 §5.3).
**Technical spec**
- Code: `src/network/request-proxy.ts`, SW `proxy()` (11 §5.1), client map + path claims LRU.
- Tests: `tests/e2e/preview-path-mode.spec.ts`.

### S7.4 — Subdomain routing mode
**Priority** P1 · **Points** 5 · **Depends on** S7.3
**Story:** As Samboy, I want each preview on its own origin, so that SPA routing and deep links work exactly like production.
**Acceptance criteria**
1. `previewUrl(5173)` returns `https://{id}-5173.preview.example.com/` when `previewMode: 'subdomain'`.
2. Reloading `/about` inside a React Router app shows the about page.
3. Each preview origin gets its own relay + SW registration automatically.
**Technical spec**
- Code: `Runtime.previewUrl`, relay-per-origin manager in `src/sdk/runtime.ts`, SW host parsing.
- Tests: `tests/e2e/preview-subdomain.spec.ts` with `*.preview.localtest.me`.

### S7.5 — WebSockets via VirtualWebSocket and WebSocketBridge
**Priority** P0 · **Points** 8 · **Depends on** S7.3
**Story:** As Vite's HMR client, I want my WebSocket to reach the dev server, so that edits update instantly.
**Acceptance criteria**
1. A `ws` echo server in a worker echoes text and binary frames to a preview page.
2. Close codes/reasons propagate both ways.
3. WebSockets to external hosts use the real browser `WebSocket`.
4. Vite HMR round-trip (edit → update) works in the M5 E2E test.
**Technical spec**
- Code: `src/network/virtual-websocket.ts` (patched by bridge before guest scripts), `src/network/ws-bridge.ts`, `upgrade` support in `http.ts`.
- Tests: `tests/e2e/websocket.spec.ts`.

### S7.6 — Preview bridge and console/error forwarding
**Priority** P0 · **Points** 5 · **Depends on** S7.3
**Story:** As BuilderBot, I want preview errors as structured data, so that I can fix code automatically.
**Acceptance criteria**
1. `console.error` and uncaught errors in the preview arrive at the host as `preview-console`/`preview-error` events with file, line, column.
2. URL changes (pushState, popstate) emit `preview-navigate`.
3. Host ignores bridge messages whose `event.origin` isn't the preview origin.
**Technical spec**
- Code: `src/network/preview-bridge.ts` (built to string, injected before `</head>`), SDK events in `src/sdk/events.ts`.
- Tests: `tests/e2e/preview-bridge.spec.ts`.

### S7.7 — Egress policy for guest fetch
**Priority** P1 · **Points** 3 · **Depends on** S6.1
**Story:** As a security-conscious integrator, I want guest network calls restricted, so that guest code can't use my users' sessions.
**Acceptance criteria**
1. Guest `fetch(hostOrigin + '/api/me')` throws `ERR_EGRESS_BLOCKED`.
2. Guest requests use `credentials: 'omit'`.
3. A CORS-blocked request throws `ERR_EGRESS_CORS` with a hint; with `egressProxy` configured the request is rewritten.
4. `fetch('http://localhost:3000')` routes to the in-runtime server.
**Technical spec**
- Code: egress wrapper in `src/threading/worker-entry.ts` (`setupGlobals`), loopback routing in `http.ts`.
- Tests: `tests/browser/network/egress.browser.test.ts`.

# E8 — Package manager
**Goal:** `npm install` in the browser that is correct, deterministic, cached and safe.
**Real-world scenario:** On a slow 3G connection Amina installs the template once (about 15 s). The next day, offline, she reloads and `npm install` finishes in about a second from cache.

### S8.1 — RegistryClient and MetadataCache
**Priority** P0 · **Points** 5 · **Depends on** S1.4
**Story:** As the installer, I want fast, cached metadata, so that resolution is quick and works offline.
**Acceptance criteria**
1. Requests use the abbreviated `Accept` header and escaped scoped names.
2. Cached metadata younger than 10 min is used without network; older is revalidated with `If-None-Match`.
3. Offline with stale cache → served with a warning.
4. Unreachable package distinguishes `ERR_PACKAGE_NOT_FOUND` vs `ERR_REGISTRY_UNREACHABLE` via the search probe (12 §2).
**Technical spec**
- Code: `src/packages/registry-client.ts`, `src/persistence/metadata-cache.ts` (IDB `nn-meta`).
- Tests: fixture registry server; offline mode via Playwright `context.setOffline(true)`.

### S8.2 — VersionResolver and peer/optional handling
**Priority** P0 · **Points** 8 · **Depends on** S8.1
**Story:** As a developer, I want ranges resolved like npm, so that my app gets the same versions everywhere.
**Acceptance criteria**
1. Fixtures for ranges, prereleases, dist-tags and `npm:` aliases resolve as npm 10 does.
2. Missing peers are auto-installed; conflicts raise `ERR_PEER_CONFLICT` unless `--legacy-peer-deps`/`--force`.
3. Native platform optional packages are skipped (list in 12 §3).
4. `react` and `react-dom` at different versions fail with `ERR_PEER_CONFLICT`.
**Technical spec**
- Code: `src/packages/version-resolver.ts`, `semver.ts`.
- Tests: `tests/unit/packages/resolver.test.ts`.

### S8.3 — Tree builder, hoisting and lockfile v3
**Priority** P0 · **Points** 8 · **Depends on** S8.2
**Story:** As a developer, I want the same `node_modules` layout and lockfile as npm, so that tools behave identically.
**Acceptance criteria**
1. For 20 sample projects, tree shape equals real npm's (CI-generated expectations).
2. Lockfile v3 output is byte-identical across two runs.
3. With a satisfying lockfile, no resolution network calls occur (lockfile mode).
**Technical spec**
- Code: `src/packages/tree-builder.ts`, `lockfile.ts`.
- Tests: `tests/unit/packages/hoisting.test.ts`, `lockfile.test.ts`.

### S8.4 — Tarball fetch, integrity, extraction and TarballCache
**Priority** P0 · **Points** 8 · **Depends on** S8.3, S2.2
**Story:** As the installer, I want verified, cached, fast extraction, so that installs are safe and quick.
**Acceptance criteria**
1. Integrity mismatch → `ERR_INTEGRITY`, nothing written for that package.
2. PAX long names, GNU long names and symlinks extract correctly; `..` paths are rejected (`ERR_TAR_PATH`).
3. Warm install of the template extracts ≤ 600 ms.
4. Kernel main-thread tasks stay ≤ 50 ms during extraction (batches of ≤ 500 files).
**Technical spec**
- Code: `src/packages/archive-extractor.ts` (runs in install worker), `src/persistence/tarball-cache.ts`, `MemoryVolume.applyBatch`.
- Tests: `tests/browser/packages/extract.browser.test.ts` with crafted tarballs.

### S8.5 — DependencyInstaller job, bin links and progress
**Priority** P0 · **Points** 5 · **Depends on** S8.4
**Story:** As Amina, I want clear progress and working `.bin` commands, so that I know what's happening and can run `vite`.
**Acceptance criteria**
1. Job passes through the states in 05 §6.3 and emits progress events with counts and bytes.
2. `.bin/vite` is a symlink to `../vite/bin/vite.js` with the exec bit set.
3. A second install queues and prints `waiting for another install…`.
4. Ctrl-C cancels; the next install repairs the tree.
5. `node_modules/.vite` is cleared after any dependency change.
**Technical spec**
- Code: `src/packages/installer.ts` (`DependencyInstaller`), `bin-shims.ts`.
- Tests: `tests/browser/packages/installer.browser.test.ts`.

### S8.6 — npm CLI and npx
**Priority** P0 · **Points** 5 · **Depends on** S8.5, S10.3
**Story:** As a developer, I want familiar `npm` commands, so that tutorials work unchanged.
**Acceptance criteria**
1. Commands in 12 §11 work with npm-like output (`added 118 packages in 2s`).
2. `npm install -D x` updates `devDependencies` preserving key order and indentation.
3. `npm run dev` sets `npm_lifecycle_event`, prepends `.bin` to PATH and runs pre/post scripts.
4. `npx cowsay hi` installs to `/tmp/npx/<hash>` and runs.
5. Lifecycle scripts are skipped and listed unless allow-listed.
**Technical spec**
- Code: `src/packages/npm-cli.ts` (worker side), `npm-install` protocol message.
- Tests: `tests/browser/packages/npm-cli.browser.test.ts`.

### S8.7 — Registry proxy template
**Priority** P1 · **Points** 3 · **Depends on** S8.1
**Story:** As Samboy, I want a deployable npm proxy, so that my Nigerian users get fast, CORS-correct installs.
**Acceptance criteria**
1. `examples/registry-proxy` deploys with `wrangler deploy`.
2. 404s include `Access-Control-Allow-Origin`.
3. Tarballs are cached for 1 year, metadata for 10 min; tarball URLs are rewritten to the proxy by the client.
**Technical spec**
- Code: `examples/registry-proxy/worker.ts` (06 §7), Laravel variant `examples/registry-proxy/laravel/RegistryProxyController.php`.
- Tests: `examples/registry-proxy/test.mjs` using Miniflare.

# E9 — Bundlers, WASM & WASI (Vite + Tailwind)
**Goal:** Vite 7 + React 19 + Tailwind 4 dev server with HMR inside the browser, then Vite 8.
**Real-world scenario:** Samboy's AI generates a landing page; BuilderBot runs `npm run dev`; the preview shows the Tailwind-styled page in under 6 s, and each AI edit appears in under 300 ms.

### S9.1 — Spike: napi-rs WASI loading strategy
**Priority** P0 · **Points** 5 · **Depends on** S4.6, S6.2
**Story:** As Musa, I want to know which loader strategy works for Oxide and Rolldown, so that we don't build the wrong thing.
**Acceptance criteria**
1. A written decision record (`docs/adr/0003-napi-wasi-loader.md`) compares Strategy A and B (13 §5.2) with measurements.
2. A prototype loads `@tailwindcss/oxide-wasm32-wasi` and scans a fixture folder in a worker.
3. Open risks for Rolldown are listed with a go/no-go for v1.
**Technical spec**
- Code: throwaway prototype under `spikes/napi-wasi/` (not shipped).
- Tests: manual + one browser test kept as a regression check.

### S9.2 — WASI Preview 1 host with threads
**Priority** P0 · **Points** 13 · **Depends on** S9.1, S3.4
**Story:** As a WASM tool, I want a WASI environment backed by the runtime's disk, so that Rust tools can read and write files.
**Acceptance criteria**
1. The `wasi-testsuite` subset (fd, path, clock, random, environ) passes.
2. Errno mapping per 13 §4 is correct for all FS errors.
3. `thread-spawn` starts thread workers sharing memory; a threaded test program computes the right result.
4. Path escapes above a preopen return `ENOTCAPABLE`.
**Technical spec**
- Code: `src/polyfills/wasi/wasi-host.ts`, `wasi-threads.ts`, `src/polyfills/node/wasi.ts` (`node:wasi` class).
- Tests: `tests/browser/wasi/*.browser.test.ts`, wasm fixtures in LFS.

### S9.3 — esbuild polyfill over esbuild-wasm
**Priority** P0 · **Points** 8 · **Depends on** S6.2, S8.5
**Story:** As Vite 7, I want `esbuild.transform`, `build` and `context`, so that dev transforms and dependency pre-bundling work.
**Acceptance criteria**
1. `transform` handles TS/TSX/JSX with the same output as native esbuild of the same version (normalised).
2. `build` with user plugins resolves and loads from WorkerVFS; `write: true` writes files.
3. `context().rebuild()` and watch mode re-run on file change.
4. `transformSync` works in full mode (helper thread) and throws `ERR_SYNC_UNAVAILABLE` in degraded mode.
5. Warm init < 150 ms via `WasmModuleCache`.
**Technical spec**
- Code: `src/polyfills/bundlers/esbuild.ts` (13 §3.2), `src/persistence/wasm-module-cache.ts`.
- Tests: `tests/browser/bundlers/esbuild.browser.test.ts`.

### S9.4 — rollup polyfill over @rollup/browser
**Priority** P0 · **Points** 5 · **Depends on** S9.3
**Story:** As Vite 7, I want `rollup` and `rollup/parseAst`, so that dev parsing and production builds work.
**Acceptance criteria**
1. `rollup()` + `bundle.write()` writes chunks and sourcemaps into WorkerVFS.
2. `parseAst`/`parseAstAsync` return ESTree compatible with Vite's usage.
3. `VERSION` equals the installed rollup version.
**Technical spec**
- Code: `src/polyfills/bundlers/rollup.ts` (13 §3.3).
- Tests: `tests/browser/bundlers/rollup.browser.test.ts`.

### S9.5 — lightningcss and Tailwind Oxide polyfills
**Priority** P0 · **Points** 8 · **Depends on** S9.2, S8.5
**Story:** As Tailwind v4, I want Oxide and LightningCSS available, so that utility classes compile.
**Acceptance criteria**
1. `lightningcss.transform` and `bundleAsync` match native output for fixtures.
2. Oxide scanner finds classes in `.tsx` files; adding a class in a **new** file updates CSS within 300 ms.
3. In degraded mode Tailwind 4 fails with a clear `ERR_FEATURE_UNAVAILABLE_DEGRADED` message suggesting Tailwind 3.
4. Business rule 02 §7.6 (touch CSS entries last) is applied by `runtime.fs.writeFiles()` batches.
**Technical spec**
- Code: `src/polyfills/bundlers/lightningcss.ts`, `tailwind-oxide.ts`, `src/polyfills/wasi/napi-loader.ts`, `runtime.fs.writeFiles` in `src/sdk/fs-api.ts`.
- Tests: `tests/browser/bundlers/tailwind.browser.test.ts`.

### S9.6 — Vite 7 + React 19 + Tailwind 4 template end-to-end (M5)
**Priority** P0 · **Points** 13 · **Depends on** S9.3, S9.4, S9.5, S7.5, S8.6
**Story:** As Amina, I want `npm run dev` on the template to give me a live app with HMR, so that I can learn React in my browser.
**Acceptance criteria**
1. Cold: preview renders within 6 s after `npm run dev` on the reference desktop; warm within 2.5 s.
2. Editing `App.tsx` updates the page via HMR (no full reload) within 300 ms, keeping React state.
3. A syntax error shows Vite's overlay and a `preview-error` event; fixing it recovers.
4. `vite build` produces `dist/index.html` and hashed assets.
**Technical spec**
- Code: `examples/templates/react-vite-tailwind` with pinned versions; fixes across polyfills found by this story are tracked as sub-tasks.
- Tests: `tests/e2e/template-vite7.spec.ts` (M5 exit test).

### S9.7 — Vite 8 (Rolldown) support
**Priority** P1 · **Points** 13 · **Depends on** S9.6, S9.2
**Story:** As Tunde, I want the newest Vite to work, so that I'm not stuck on old tooling.
**Acceptance criteria**
1. Vite 8 template dev server boots with HMR in Chromium and Firefox.
2. `@rolldown/binding-*` requests resolve to the `wasm32-wasi` binding.
3. Degraded mode prints the Vite 8 shared-memory message from 13 §3.4.
4. `vite build` output equals Node's build after hash normalisation.
**Technical spec**
- Code: `src/polyfills/bundlers/rolldown.ts`, resolver hook, napi loader reuse.
- Tests: `tests/e2e/template-vite8.spec.ts`.

# E10 — Shell & terminal
**Goal:** a bash-like shell in xterm.js that runs tutorials' commands unchanged.
**Real-world scenario:** Amina types `mkdir -p src/components && ls src | grep comp && npm run dev`, then presses ↑ to recall it tomorrow after reloading the page.

### S10.1 — Lexer and parser (AST)
**Priority** P0 · **Points** 8 · **Depends on** S1.4
**Story:** As the shell, I want POSIX-style parsing, so that real command lines work.
**Acceptance criteria**
1. ~300 golden command lines produce the frozen ASTs (pipelines, `&&`/`||`/`;`/`&`, redirections, quotes, subshells, groups, assignments).
2. Incomplete input (open quote, trailing `|`) returns `IncompleteInput`.
3. Syntax errors print `bash: syntax error near unexpected token '…'` with exit 2.
**Technical spec**
- Code: `src/shell/lexer.ts`, `parser.ts`, `ast.ts` (grammar 14 §3).
- Tests: `tests/unit/shell/parser.test.ts` + `tests/fixtures/shell/*.json`.

### S10.2 — Expansion and globbing
**Priority** P0 · **Points** 5 · **Depends on** S10.1, S3.2
**Story:** As a user, I want `$VAR`, `$(cmd)`, `~` and globs to expand like bash, so that scripts behave predictably.
**Acceptance criteria**
1. Expansion order and results match 14 §4 for 80 table cases.
2. `ls src/*.tsx` expands against WorkerVFS; no match leaves the pattern literal.
3. `${VAR:-default}` and `$?` work.
**Technical spec**
- Code: `src/shell/expansion.ts`, `glob.ts`.
- Tests: `tests/browser/shell/expansion.browser.test.ts`.

### S10.3 — Interpreter, pipelines, redirections and builtins
**Priority** P0 · **Points** 8 · **Depends on** S10.2, S4.4
**Story:** As a user, I want pipes, redirects and builtins, so that I can work like on Linux.
**Acceptance criteria**
1. `echo hi > a.txt && cat a.txt | wc -c` prints `3`.
2. `node x.js 2>&1 | grep err` captures stderr through the pipe.
3. `cd`, `export`, `env`, `which`, `exit`, `source` behave per 14 §6; `cd` changes cwd for later children.
4. Command not found → 127; subshell changes don't leak.
**Technical spec**
- Code: `src/shell/interpreter.ts` (`ShellInterpreter`), pipes between in-worker commands and kernel pipes for children.
- Tests: `tests/browser/shell/interpreter.browser.test.ts`.

### S10.4 — Coreutils commands
**Priority** P0 · **Points** 8 · **Depends on** S10.3
**Story:** As a user, I want common Unix commands, so that tutorials and npm scripts work.
**Acceptance criteria**
1. Each command in 14 §6 supports the listed flags with GNU-compatible output for the test fixtures.
2. `ls --color=auto` colours directories/executables only when stdout is a TTY.
3. `rm -rf node_modules` on 5k files completes < 1 s.
**Technical spec**
- Code: `src/shell/commands/*.ts` with the `Command` signature (14 §6).
- Tests: `tests/browser/shell/commands/*.browser.test.ts`.

### S10.5 — TerminalBridge, raw mode and resize
**Priority** P0 · **Points** 5 · **Depends on** S10.3
**Story:** As an integrator, I want one call to attach xterm.js to a shell, so that I get a working terminal.
**Acceptance criteria**
1. `new TerminalBridge(term, runtime).start()` shows a prompt `user:~/project$`.
2. Raw-mode programs (`@inquirer/prompts` select list) respond to arrow keys.
3. Resizing the container updates `process.stdout.columns` in the foreground process within 100 ms.
4. Ctrl-C echoes `^C` and sends SIGINT to the foreground group.
**Technical spec**
- Code: `src/shell/terminal-bridge.ts`, `FitAddon` + `ResizeObserver`, `raw-mode` message.
- Tests: `tests/e2e/terminal.spec.ts`.

### S10.6 — LineEditor, history and completion
**Priority** P0 · **Points** 5 · **Depends on** S10.5
**Story:** As Amina, I want arrow-key history and Tab completion, so that typing on a phone is bearable.
**Acceptance criteria**
1. Keys in 14 §8 work, including wide characters.
2. History persists 1,000 lines per instance across reloads.
3. Tab completes commands, paths (dirs end with `/`) and `npm run` script names.
**Technical spec**
- Code: `src/shell/line-editor.ts`, IDB store `nn-shell` via kernel.
- Tests: `tests/e2e/line-editor.spec.ts`.

# E11 — Persistence & Host SDK
**Goal:** a polished public SDK with boot/dispose, file APIs, events and persistence.
**Real-world scenario:** Samboy embeds NovaNode with 30 lines of code. Users close the tab mid-edit; when they return, the project is exactly as they left it and `node_modules` is restored from cache.

### S11.1 — Runtime.boot / dispose and state machine
**Priority** P0 · **Points** 8 · **Depends on** S4.1, S7.2, S1.5
**Story:** As Samboy, I want a single boot call with clear states, so that integration is simple.
**Acceptance criteria**
1. Boot follows the 05 §6.1 state machine; `runtime.state` and `runtime.features` are accurate.
2. Not isolated → `degraded` with a warning; never throws for that reason.
3. Second boot with the same `instanceId` → `ERR_RUNTIME_EXISTS`.
4. `dispose()` terminates workers, unregisters the instance and resolves within 500 ms.
5. Mismatched artifact build hashes → `ERR_ARTIFACT_MISMATCH`.
**Technical spec**
- Code: `src/sdk/runtime.ts` (`Runtime`), boot sequence 05 §5.1.
- Tests: `tests/e2e/boot.spec.ts`.

### S11.2 — runtime.fs facade and batch writes
**Priority** P0 · **Points** 5 · **Depends on** S11.1, S2.5
**Story:** As BuilderBot, I want simple async file APIs including batch writes, so that I can write many files atomically.
**Acceptance criteria**
1. Methods in FR-2.6 work with relative paths resolved against `/project`.
2. `writeFiles([{path, contents}…])` applies atomically and touches CSS entry files last (business rule 6).
3. `watch` returns an unsubscribe function and delivers `fs-change` events.
**Technical spec**
- Code: `src/sdk/fs-api.ts`.
- Tests: `tests/browser/sdk/fs-api.browser.test.ts`.

### S11.3 — OPFS SnapshotStore and auto-save
**Priority** P0 · **Points** 5 · **Depends on** S2.5
**Story:** As Amina, I want my project saved automatically, so that I never lose work.
**Acceptance criteria**
1. Changes are saved 2 s after the last edit and on `visibilitychange → hidden`.
2. Crash during save never corrupts the previous snapshot (temp + rename).
3. Reload restores the project; `node_modules`, `.vite`, `dist` are excluded.
**Technical spec**
- Code: `src/persistence/snapshot-store.ts` in a dedicated persistence worker using `createSyncAccessHandle()`.
- Tests: `tests/e2e/persistence.spec.ts` (reload page).

### S11.4 — Restore node_modules from lockfile + cache (offline)
**Priority** P0 · **Points** 3 · **Depends on** S11.3, S8.5
**Story:** As Amina offline, I want my dependencies back after reload, so that I can keep working without data.
**Acceptance criteria**
1. With network offline and a warm tarball cache, boot + `npm install` restores the tree in ≤ 1.5 s.
2. Missing tarballs while offline produce a clear message listing the packages.
**Technical spec**
- Code: `DependencyInstaller` lockfile mode + offline flag; `Runtime.boot({ restoreDependencies: 'auto' })`.
- Tests: `tests/e2e/offline.spec.ts`.

### S11.5 — Storage management API
**Priority** P1 · **Points** 2 · **Depends on** S11.3
**Story:** As Samboy, I want to show and clear storage usage, so that users can free space on their phones.
**Acceptance criteria**
1. `runtime.storage.usage()` returns bytes per store and `navigator.storage.estimate()` totals.
2. `clearCaches()` empties tarball, metadata, wasm and transform caches without touching project snapshots.
3. `runtime.storage.persist()` requests persistent storage and returns the browser's answer.
**Technical spec**
- Code: `src/sdk/runtime.ts` `storage` namespace, `src/persistence/idb.ts`.
- Tests: `tests/browser/sdk/storage.browser.test.ts`.

# E12 — Preview, publish & diagnostics
**Goal:** ship builds, inspect the runtime, and give hosts the data for great UX.
**Real-world scenario:** After building a landing page, Samboy's user clicks Publish; NovaNode stops the dev server, builds, and hands back a zip that Samboy's backend deploys. When something crashes, Musa reads `runtime.diagnostics()` instead of guessing.

### S12.1 — runtime.publish() build and zip
**Priority** P0 · **Points** 5 · **Depends on** S9.6
**Story:** As Samboy, I want one call that builds and zips the app, so that I can deploy it.
**Acceptance criteria**
1. Dev processes are stopped (SIGTERM then SIGKILL after 2 s) and `.vite` + `dist` cleared first.
2. Build failure rejects with the build's exit code and last 50 stderr lines.
3. Success returns a `Blob` zip containing `dist/**`; zipping runs off the main thread.
4. A `memory-pressure` event during build aborts with `ERR_MEMORY_BUDGET`.
**Technical spec**
- Code: `Runtime.publish` in `src/sdk/runtime.ts`, `fflate` streaming zip in a pooled worker.
- Tests: `tests/e2e/publish.spec.ts`.

### S12.2 — Project export/import as zip
**Priority** P1 · **Points** 3 · **Depends on** S11.2
**Story:** As Tunde, I want to download my project and import it elsewhere, so that I'm never locked in.
**Acceptance criteria**
1. `runtime.fs.export('/project', { format: 'zip' })` excludes `node_modules`, `.vite`, `dist`.
2. Importing a zip via `runtime.fs.import(blob)` restores files with modes.
**Technical spec**
- Code: `src/sdk/fs-api.ts` + `fflate` unzip.
- Tests: `tests/browser/sdk/zip.browser.test.ts`.

### S12.3 — Diagnostics and process listing
**Priority** P0 · **Points** 3 · **Depends on** S4.2, S3.1
**Story:** As Musa, I want a full health snapshot, so that bugs can be diagnosed from user reports.
**Acceptance criteria**
1. `runtime.diagnostics()` returns all fields in FR-14.2.
2. `runtime.ps()` lists processes per FR-4.8.
3. `runtime.logs({ level, since })` returns ring-buffer entries.
**Technical spec**
- Code: `src/sdk/runtime.ts`, `src/shared/logger.ts`.
- Tests: `tests/browser/sdk/diagnostics.browser.test.ts`.

### S12.4 — Reference IDE shell example
**Priority** P1 · **Points** 8 · **Depends on** S10.5, S7.6, S11.2
**Story:** As Samboy, I want a working reference IDE, so that I can copy patterns instead of starting from zero.
**Acceptance criteria**
1. `examples/ide-shell` implements the layout in 03 §3 (file tree, editor, preview, terminal tabs, ports, problems).
2. Mobile layout uses bottom tabs below 768 px.
3. Degraded banner appears in Safari.
4. Lighthouse accessibility score ≥ 90.
**Technical spec**
- Code: `examples/ide-shell` (Vite + React + CodeMirror 6), themes from `novanode/themes`.
- Tests: `tests/e2e/ide-shell.spec.ts`.

### S12.5 — Error overlay data and DOM inspector
**Priority** P2 · **Points** 5 · **Depends on** S7.6
**Story:** As BuilderBot, I want precise error locations and selected-element info, so that "fix with AI" and "edit this element" features work.
**Acceptance criteria**
1. `preview-error` events include a code frame (5 lines) resolved through source maps when present.
2. Inspector mode highlights hovered elements and emits `preview-select` with a CSS selector and nearest component file hint.
**Technical spec**
- Code: `src/network/preview-bridge.ts` (inspector module), source-map lookup via `source-map-js` (lazy).
- Tests: `tests/e2e/inspector.spec.ts`.

# E13 — Security, performance & release hardening
**Goal:** make v1.0 safe, fast on phones, compatible, documented and released.
**Real-world scenario:** Before launch, Samboy runs the security checklist, the compatibility suite reaches 92 %, and Amina's Tecno phone opens the template in under 6 s.

### S13.1 — Security controls and fuzzing
**Priority** P0 · **Points** 8 · **Depends on** S7.7, S4.5
**Story:** As Samboy, I want guest code contained as far as the browser allows, so that my users' accounts are safe.
**Acceptance criteria**
1. All controls T1–T15 in 16 §3 implemented or explicitly accepted in an ADR.
2. Guest scope has no `indexedDB`, `caches`, `navigator.storage`, raw `Worker` constructors.
3. Fuzzing 10k protocol messages and 1k crafted tarballs causes no kernel crash.
4. Security E2E scenarios (15 §5 #9) pass.
**Technical spec**
- Code: `setupGlobals` hardening, `protocol.ts` guards, tar validation.
- Tests: `tests/browser/security/*.browser.test.ts`, `tests/e2e/security.spec.ts`.

### S13.2 — Performance budgets on mobile
**Priority** P0 · **Points** 8 · **Depends on** S9.6
**Story:** As Amina, I want the runtime to be usable on my phone, so that I can learn without a laptop.
**Acceptance criteria**
1. All 01 §8 targets met on the reference device profile (CPU ×4 throttle, 4 GB RAM Android).
2. Peak tab memory for the template ≤ 700 MB.
3. Nightly perf job fails on > 15 % regression.
**Technical spec**
- Code: profiling fixes across subsystems; `performance.measure` marks named `nn:*`.
- Tests: `tests/perf/*.spec.ts` with CDP throttling.

### S13.3 — Compatibility suite to ≥ 90 %
**Priority** P0 · **Points** 8 · **Depends on** S9.6, S10.4
**Story:** As BuilderBot, I want popular packages to just work, so that generated apps run first time.
**Acceptance criteria**
1. Harness installs and smoke-tests every package in 15 §6.
2. Pass rate ≥ 90 %; failures documented with issue links and user-facing hints.
**Technical spec**
- Code: `tests/compat/run.mjs`, one smoke script per package in `tests/compat/cases/`.
- Tests: CI main job.

### S13.4 — Degraded-mode experience (Safari/iOS)
**Priority** P0 · **Points** 5 · **Depends on** S3.5, S11.1
**Story:** As Tunde on Safari, I want a working subset with honest messages, so that I'm not confused.
**Acceptance criteria**
1. Scenario 15 §5 #8 passes in WebKit.
2. Every unavailable feature returns `ERR_FEATURE_UNAVAILABLE_DEGRADED` with a hint.
3. `runtime.features` drives the IDE's degraded banner.
**Technical spec**
- Code: feature gates in polyfills/bundlers; Tailwind 3 template variant `examples/templates/react-vite-tailwind3`.
- Tests: WebKit E2E project.

### S13.5 — Documentation, error pages and 1.0 release
**Priority** P0 · **Points** 5 · **Depends on** S13.1, S13.3
**Story:** As an integrator, I want clear docs and a stable release, so that I can build on NovaNode confidently.
**Acceptance criteria**
1. Docs site covers quick start, hosting (06), API reference (TypeDoc), every error code page, and the support matrix.
2. Changesets release publishes `novanode@1.0.0` and deploys preview-origin artifacts.
3. Go-live checklist (06 §11) completed in staging.
**Technical spec**
- Code: `docs/` (VitePress), TypeDoc, release workflow (06 §9).
- Tests: link checker in CI.

### S13.6 — Hardening option: workers on the preview origin
**Priority** P2 · **Points** 8 · **Depends on** S13.1
**Story:** As a security-sensitive integrator, I want guest processes to run off my origin entirely, so that threat T1/T2 disappears.
**Acceptance criteria**
1. With `boot({ isolateWorkers: true })`, Process Workers are created by the relay on the preview origin; kernel communicates through MessagePorts.
2. Guest `fetch('/api/me')` can no longer carry host cookies (different origin).
3. Performance overhead ≤ 10 % on the template E2E timings.
**Technical spec**
- Code: `WorkerPool` remote mode, relay worker factory. A `SharedArrayBuffer` can't be posted to a cross-origin frame, so the kernel must move to the preview origin with the workers (the host keeps only the SDK facade) or the mirror runs there. Decide in an ADR before starting.
- Tests: `tests/e2e/isolated-workers.spec.ts`.

---

## Appendix A — Traceability (PRD → Stories)

| FR group | Stories |
|---|---|
| FR-1 Boot, SDK, lifecycle | S1.5, S11.1, S11.2 |
| FR-2 Virtual filesystem | S2.1, S2.2, S2.3, S2.4, S2.5, S11.2 |
| FR-3 Shared memory & sync | S3.1, S3.2, S3.3, S3.4, S3.5 |
| FR-4 Processes | S4.1, S4.2, S4.3, S4.4, S4.5, S4.6, S12.3 |
| FR-5 Script engine | S5.1, S5.2, S5.3, S5.4, S5.5, S5.6 |
| FR-6 Node polyfills | S6.1, S6.2, S6.3, S6.4, S6.5, S6.6 |
| FR-7 Virtual networking | S7.1, S7.2, S7.3, S7.4, S7.5, S7.6, S7.7 |
| FR-8 Package manager | S8.1, S8.2, S8.3, S8.4, S8.5, S8.6, S8.7 |
| FR-9 Bundlers, WASM, WASI | S9.1, S9.2, S9.3, S9.4, S9.5, S9.6, S9.7 |
| FR-10 Shell & terminal | S10.1, S10.2, S10.3, S10.4, S10.5, S10.6 |
| FR-11 Persistence | S11.3, S11.4, S11.5 |
| FR-12 Preview & dev tools | S7.6, S12.4, S12.5 |
| FR-13 Publish & export | S12.1, S12.2 |
| FR-14 Observability | S4.5, S12.3 |
| NFR-1…NFR-14 | S13.1 (NFR-5/6), S13.2 (NFR-1/3), S13.3 (NFR-11), S13.4 (NFR-7), S1.1 (NFR-8/10), S8.3 (NFR-13), S11.4 (NFR-12), S12.4 (NFR-9) |

## Appendix B — Suggested sprint plan (2-week sprints, 1–2 developers)

| Sprint | Milestone | Stories |
|---|---|---|
| 1 | M0 | S1.1, S1.2, S1.3, S1.4, S1.5 |
| 2–3 | M1 | S2.1, S2.2, S2.3, S2.4, S2.5 |
| 4–5 | M1 | S3.1, S3.2, S3.3, S3.4, S3.5 |
| 6–7 | M2 | S4.1, S4.2, S4.3, S4.5, S5.1, S5.2 |
| 8–9 | M2 | S5.3, S5.4, S5.5, S5.6, S6.1 |
| 10–11 | M2/M3 | S6.2, S6.3, S6.4, S6.5, S6.6, S4.4 |
| 12–13 | M3 | S7.1, S7.2, S7.3, S7.5, S7.6, S11.1 |
| 14–15 | M4 | S8.1, S8.2, S8.3, S8.4, S8.5 |
| 16–17 | M4/M6 | S10.1, S10.2, S10.3, S8.6, S11.2, S11.3 |
| 18–20 | M5 | S9.1, S9.2, S9.3, S9.4, S4.6 |
| 21–23 | M5 | S9.5, S9.6 |
| 24–25 | M6 | S10.4, S10.5, S10.6, S12.1, S12.3, S11.4 |
| 26–28 | M7 | S13.1, S13.2, S13.3, S13.4, S7.7, S7.4, S8.7 |
| 29–30 | M7 | S9.7, S11.5, S12.2, S12.4, S13.5 (S12.5, S13.6 post-1.0 if time) |
