# CLAUDE.md — NovaNode (browser-native Node.js runtime)

Context for AI coding agents working in this repository. Read this first, then `specs/05-ARCHITECTURE.md`.

## What this repo is
A TypeScript library that runs Node.js programs, `npm install`, Vite and a bash shell **inside a browser tab**.
Main thread = kernel (filesystem, processes, ports, installer). Each process = one Web Worker. A Service Worker on a
separate **preview origin** routes HTTP from the preview iframe to guest servers.

## Where the documents live
| Path | What |
|---|---|
| `CLAUDE.md` | This file (repo root). |
| `BUILD-PLAN.md` | Master execution plan + progress tracker. Read its §0, update task statuses as you work. |
| `00-README.md` | Map of the spec pack + glossary + version targets (repo root). |
| `specs/01-PROJECT-OVERVIEW.md` … `specs/16-SECURITY-THREAT-MODEL.md` | The numbered specs. A bare reference such as "05" or `05-ARCHITECTURE.md` always means `specs/05-ARCHITECTURE.md`. |
| `specs/contex.md` | Earlier draft blueprint. Superseded wherever it conflicts with `specs/05`–`specs/14`. |
| `docs/VERSIONS.md`, `docs/adr/` | Pinned versions and decision records (created in BUILD-PLAN Phase 0). |

## Golden rules (never break these)
1. **Single writer.** Only `MemoryVolume` (kernel, main thread) mutates the filesystem. Workers send `VfsOp`s.
2. **Main thread never blocks and never runs guest code.** No `Atomics.wait`, `eval` or `new Function` in `src/sdk`, `src/vfs`, `src/network`, kernel parts of `src/threading`.
3. **Names are canonical.** Use the class, message, status and error names from `specs/05-ARCHITECTURE.md` and `specs/07`–`specs/14`. Don't invent synonyms.
4. **Protocol changes** go in `src/shared/protocol.ts`, then run `npm run gen:guards` and commit the generated file.
5. **Node fidelity over cleverness.** Match Node 22 behaviour, error codes and messages. If unsure, write a test that runs the same case in real Node (Node CI job) and assert the browser matches.
6. **Unsupported must be loud.** Throw `ERR_NOT_SUPPORTED_IN_BROWSER` / `ERR_FEATURE_UNAVAILABLE_DEGRADED` with a hint, never silently no-op.
7. **Every feature has a degraded-mode answer** (no `SharedArrayBuffer`): a fallback or a clear error.
8. **Security:** guest code is untrusted. Validate every message, cap sizes, never pass host secrets into guest `env`, never touch host cookies/storage from guest scope (see `specs/16-SECURITY-THREAT-MODEL.md`).

## Layout
```
src/sdk        public API (Runtime, fs/npm facades, ProcessHandle, features)
src/shared     errors, protocol, path, hash, logger, constants (usable everywhere)
src/vfs        MemoryVolume, nodes, watchers, fd table, snapshots
src/threading  SharedVFS, SyncChannel, ProcessManager, WorkerPool, lazy fs, worker-entry
src/engine     ScriptEngine, resolver, ESM transform, TS strip, JSX, caches, event loop   (worker only)
src/polyfills  node:* modules, package shims, bundlers, WASI                              (worker only)
src/network    PortRegistry, RequestProxy, WS bridge, relay, service worker, preview bridge
src/packages   registry client, resolver, hoisting, lockfile, extractor, installer, npm CLI
src/persistence OPFS snapshot store, IDB caches
src/shell      lexer, parser, expansion, interpreter, line editor, terminal bridge, commands/
```
Dependency direction: `sdk → kernel (vfs/threading/network/packages/persistence) → shared`. `engine`, `polyfills`, `shell` are worker-side. Enforced by `eslint-plugin-boundaries`.

## Commands
```
npm run dev            # host https://host.localtest.me:5443 + preview https://preview.localtest.me:5444
npm test               # unit (Node)
npm run test:browser   # Vitest browser mode (Chromium + Firefox)
npm run test:e2e       # Playwright (Chromium, Firefox, WebKit)
npm run test:compat    # npm package compatibility suite
npm run build          # SDK + __worker__.js + __runtime_sw__.js + __nn_relay__.html
npm run gen:guards     # regenerate protocol guards
```

## How to work a story
1. Find the story's task in `BUILD-PLAN.md` and the story in `specs/04-EPICS-AND-STORIES.md` (do milestones in order M0 → M7). Mark the task 🟨 in `BUILD-PLAN.md` when you start.
2. Read the linked subsystem spec section (`specs/07`–`specs/14`).
3. Write the acceptance criteria as tests first (file names given in the story).
4. Implement; keep files < 500 lines; TSDoc on exported symbols.
5. Run unit + browser tests in Chromium and Firefox. Check bundle size.
6. Update `specs/` if you changed a name, message or behaviour — specs and code must agree.
7. Mark the task ✅ in `BUILD-PLAN.md` and add a line to its Progress Log.

## Style
TypeScript strict, ES2022, ESM. No default exports. Errors via factories in `src/shared/errors.ts`.
Binary data as `Uint8Array`; transfer `ArrayBuffer`s in `postMessage` when the sender no longer needs them.
Prefer small pure functions; classes for stateful subsystems (`MemoryVolume`, `ProcessManager`, …).
Logging: `logger.child('vfs')` etc.; no `console.log` in library code.

## Version targets
Node API surface: Node 22 (`process.version = 'v22.12.0'`). Guest toolchains: Vite 7 (esbuild-wasm + @rollup/browser) first,
Vite 8 (Rolldown WASI) second; Tailwind 4 via `@tailwindcss/oxide-wasm32-wasi` (needs shared memory). Re-check versions in
`docs/VERSIONS.md` before upgrading templates.
