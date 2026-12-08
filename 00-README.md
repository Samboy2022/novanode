# NovaNode — Browser-Native Node.js Runtime · Specification Pack

> **Working codename:** NovaNode (rename freely; it appears only in package names and headers).
> **What it is:** a TypeScript library that turns a browser tab into a small Node.js computer: a POSIX-like
> in-memory filesystem, Web-Worker "processes", a Node.js standard-library layer, an in-browser `npm install`,
> virtual HTTP/WebSocket servers served through a Service Worker, WASM bundlers (Vite + Tailwind CSS v4 with HMR),
> and an `xterm.js` bash shell. **No backend container ever runs user code.**
> **Status:** Draft v1.0 · December 2026 · Owner: Samboy (Misnova Technologies Ltd)

---

## How to read this pack

| # | File | Read it when… | Audience |
|---|---|---|---|
| 00 | `00-README.md` | First. Map of the pack + glossary. | Everyone |
| 01 | `specs/01-PROJECT-OVERVIEW.md` | You need the why, scope, milestones, stack. | Everyone |
| 02 | `specs/02-PRD.md` | You need the exact requirements (FR/NFR IDs) and rules. | Product, QA, devs |
| 03 | `specs/03-DESIGN-SYSTEM.md` | You build the public SDK API, the terminal/IDE UI, error formats. | SDK + UI devs |
| 04 | `specs/04-EPICS-AND-STORIES.md` | You plan sprints or implement a story. | Devs, AI agents |
| 05 | `specs/05-ARCHITECTURE.md` | You need the big picture: threads, folders, data flow, state machines. | Senior devs |
| 06 | `specs/06-DEPLOYMENT-AND-DEV-SETUP.md` | You set up the repo, CI, headers, hosting, releases. | DevOps, all devs |
| 07 | `specs/07-VFS-AND-SHARED-MEMORY.md` | You implement MemoryVolume, SharedVFS, SyncChannel, snapshots. | Core devs |
| 08 | `specs/08-PROCESS-MODEL-AND-WORKER-PROTOCOL.md` | You implement ProcessManager, workers, the message protocol. | Core devs |
| 09 | `specs/09-SCRIPT-ENGINE.md` | You implement require/import, TS stripping, ESM→CJS, the event loop. | Core devs |
| 10 | `specs/10-NODE-POLYFILLS.md` | You implement `fs`, `http`, `child_process`, `crypto`, … | Core devs |
| 11 | `specs/11-NETWORKING-AND-SERVICE-WORKER.md` | You implement virtual ports, RequestProxy, the Service Worker, WebSockets. | Core devs |
| 12 | `specs/12-PACKAGE-MANAGER.md` | You implement the registry client, semver solver, tarball extraction, caches. | Core devs |
| 13 | `specs/13-BUNDLERS-WASM-AND-WASI.md` | You make esbuild / Rollup / Rolldown / LightningCSS / Tailwind Oxide run. | Core devs |
| 14 | `specs/14-SHELL-AND-TERMINAL.md` | You implement the bash parser, builtins, PTY bridge to xterm.js. | Core devs |
| 15 | `specs/15-TESTING-STRATEGY.md` | You write tests or set up the browser test matrix. | Everyone |
| 16 | `specs/16-SECURITY-THREAT-MODEL.md` | You touch origins, the Service Worker, the preview, caches or the proxy. | Everyone |
| — | `CLAUDE.md` | Repo root: the context file AI coding agents read first. | AI agents |
| — | `BUILD-PLAN.md` | Repo root: phased build plan (phases → tasks → sub-tasks) and progress tracker. | AI agents, maintainers |
| — | `specs/contex.md` | Earlier draft blueprint. Superseded wherever it conflicts with `specs/05`–`specs/14`. | Reference only |

**Source of truth rule.** Names (classes, message types, status values, file paths) are defined once in
`specs/05-ARCHITECTURE.md` §4–§6 and the subsystem files `specs/07`–`specs/14`. Every other file uses them verbatim. If two files disagree,
05 wins and the other file is a bug.

---

## Glossary (canonical names)

| Term | Meaning |
|---|---|
| **Host app** | The web app that embeds NovaNode (your IDE / AI app builder). Runs on the *host origin*. |
| **Runtime** | One booted NovaNode instance in one tab. Created by `Runtime.boot()`. Has an `instanceId`. |
| **Kernel** | The main-thread part of the Runtime: MemoryVolume, ProcessManager, RequestProxy, PackageManager. |
| **MemoryVolume** | The canonical in-memory POSIX filesystem on the main thread. The only writer. |
| **SharedVFS** | A read-only mirror of MemoryVolume inside one `SharedArrayBuffer` so workers can read synchronously. |
| **SyncChannel** | A `SharedArrayBuffer` + `Atomics.wait/notify` RPC that lets a worker *block* until the kernel answers. |
| **Process** | One running program (`node`, `vite`, `sh`). Backed by one Web Worker. Has a `pid`. |
| **Process Worker** | The Web Worker running `__worker__.js` for one process. |
| **WorkerVFS** | The worker-side filesystem view: SharedVFSReader + LazyFsClient + local write overlay. |
| **ScriptEngine** | The worker-side module loader and evaluator (CJS + ESM + TS + JSX). |
| **Polyfill** | A NovaNode implementation of a Node core module (`fs`, `http`, …) or of a native-binary package (`esbuild`). |
| **Virtual port** | A number a process "listens" on. Not a real socket; a routing key in the PortRegistry. |
| **RequestProxy** | Kernel component that turns Service-Worker HTTP requests into `http-request` messages for the owning process. |
| **Runtime SW** | The Service Worker `/__runtime_sw__.js`. Intercepts `/__virtual__/{instanceId}/{port}/…`. |
| **Preview** | The iframe that shows a guest app served from a virtual port. Lives on the *preview origin*. |
| **Guest app** | The user's project running inside NovaNode (e.g. a React + Vite app). |
| **Snapshot** | A binary encoding of a MemoryVolume (manifest + one data `ArrayBuffer`). Used for persistence and worker spawn. |
| **Lean spawn** | Spawning a worker with a snapshot that excludes `node_modules`; files are pulled on demand over `lazyFsPort`. |
| **Degraded mode** | Runtime running without `SharedArrayBuffer` (no cross-origin isolation). Some features unavailable. |
| **WASM companion** | The `wasm32` build of a native npm package (e.g. `@tailwindcss/oxide-wasm32-wasi`), installed automatically. |
| **Registry proxy** | Optional small edge function that caches npm metadata/tarballs and fixes CORS gaps. Never runs user code. |

---

## Version targets (verified December 2026 — re-check at kickoff)

| Thing | Target | Note |
|---|---|---|
| Emulated Node.js API surface | Node 22 LTS semantics; `process.version = 'v22.12.0'` | Vite 8 requires Node 20.19+ / 22.12+. |
| Vite (guest) | **Vite 7.x first, then Vite 8.x** | Vite 8 (March 2026) replaced esbuild + Rollup with Rolldown. v1 supports both paths (see 13). |
| Rolldown | 1.x (stable since May 2026) | Needs its `wasm32-wasi` binding inside the runtime. |
| Tailwind CSS | 4.x (`@tailwindcss/oxide-wasm32-wasi`, a `wasm32-wasip1-threads` build) | Threads ⇒ requires `SharedArrayBuffer` ⇒ not available in degraded mode. |
| React (guest) | 19.x | `react` and `react-dom` pinned to the same exact version. |
| Terminal | `@xterm/xterm` 5.x + `@xterm/addon-fit` | |
| Library language | TypeScript 5.x, ES2022 output, ESM | |

---

## Quick start for an AI coding agent

1. Read `CLAUDE.md`, then `BUILD-PLAN.md` §0, then `specs/05-ARCHITECTURE.md`.
2. Pick the next story from `specs/04-EPICS-AND-STORIES.md` (task order in `BUILD-PLAN.md`) in milestone order (M0 → M7). Do not skip milestones.
3. Read the subsystem file the story points to (`specs/07`–`specs/14`) before writing code.
4. A story is done only when its acceptance criteria pass as automated tests (see `specs/15-TESTING-STRATEGY.md`), then mark it ✅ in `BUILD-PLAN.md`.
