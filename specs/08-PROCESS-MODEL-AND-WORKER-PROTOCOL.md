# 08 — Process Model & Worker Protocol (Technical Spec)

Covers: `ProcessManager`, `ProcessRecord`, `WorkerPool`, `WorkerKernel` (worker bootstrap), stdio, signals,
child processes, `worker_threads`, and the complete typed message protocol.
Files: `src/threading/process-manager.ts` (+ `process-types.ts`, `command-resolver.ts`, `kernel-pipe.ts`), `worker-pool.ts`, `worker-entry.ts` (+ `worker-kernel.ts`, `worker-stdio.ts`), `src/shared/protocol.ts`, `src/sdk/process-handle.ts`.

---

## 1. Concepts

| Concept | Rule |
|---|---|
| Process = Worker | Every process (`node`, `npm`, `sh`, `vite`) runs in exactly one dedicated Web Worker (`type: 'classic'`, built IIFE). |
| PID | Kernel is PID 1. User PIDs start at 100, never reused within a runtime. |
| Parent/child | `ppid` set from the spawning process (SDK spawns have `ppid = 1`). Children of a non-detached parent are killed when it exits. |
| Process group | `pgid = pid` for shell jobs; Ctrl-C sends SIGINT to the foreground group. |
| Environment | Inherited from parent, then overridden. Defaults: `HOME=/home/user`, `PATH=/project/node_modules/.bin:/usr/local/bin:/usr/bin:/bin`, `SHELL=/bin/sh`, `TERM=xterm-256color`, `USER=user`, `NOVANODE=1`, `NODE_ENV` unset. |
| cwd | Default `/project`. Must exist at spawn (`ENOENT` otherwise). |

## 2. WorkerPool

```ts
class WorkerPool {
  constructor(opts: { url: string; size: 2; init: WorkerInitPayload });
  acquire(): Promise<PooledWorker>;   // returns a warm worker, refills in background
  discard(w: PooledWorker): void;     // terminate; never return a used worker to the pool
}
```
- A worker is **single-use**: after its process exits it is terminated (no state leaks between processes).
- Warm-up = load script + receive `init` + preload P0 polyfills + (full mode) attach SAB views. Measured target ≤ 300 ms per worker on mid-range Android.
- If `acquire()` finds the pool empty, it creates a cold worker (logged as `pool-miss`).
- `init.vfsSab` is read when each worker is initialised (pass a getter), and warming/idle workers are registered for
  `vfs-sync`/`vfs-remap` from creation, so workers never start on a buffer that compaction retired. An idle worker that
  errors is removed and replaced, never handed out.
- On `memory-pressure` the pool shrinks to 0 warm workers until pressure clears.

## 3. Spawn sequence

```mermaid
sequenceDiagram
  participant C as Caller (SDK / parent worker)
  participant PM as ProcessManager
  participant WP as WorkerPool
  participant W as Worker
  C->>PM: spawn(cmd, args, opts)
  PM->>PM: resolveCommand(cmd) → {kind: node|shell|bin|builtin, entry}
  PM->>WP: acquire()
  WP-->>PM: worker (warm)
  PM->>W: exec {pid, ppid, filePath|command, args, cwd, env, isShell, terminal, lazyFsPort?, snapshot?}
  W-->>PM: started {pid}
  W-->>PM: stdout/stderr chunks…
  W-->>PM: exit {code, signal}
  PM->>PM: cleanup ports, children, fds; terminate worker
  PM-->>C: exit event
```

`resolveCommand` order: builtins registered with the runtime (`ProcessManagerOptions.builtinCommands`, implemented by `WorkerKernelOptions.targets`; none in production yet, tests register `__test-*`) → shell builtins (only when the shell is the caller) → absolute/relative path with shebang (`#!/usr/bin/env node` ⇒ node) → `node`, `npm`, `npx`, `sh`/`bash` → `PATH` search for `.bin` shims → `ENOENT` (`command not found`, exit 127).

## 4. Stdio

| Stream | Transport | Details |
|---|---|---|
| stdout / stderr | `postMessage({type:'stdout', pid, data: Uint8Array})` (transferred) | Worker batches writes per 4 ms or 32 KiB, whichever first. Kernel exposes them as `ReadableStream`s on `ProcessHandle`. |
| stdin (async) | Kernel → worker `stdin {data}` | Feeds `process.stdin` (a `Readable`). EOF via `stdin {eof:true}` (Ctrl-D). |
| stdin (sync) | SyncChannel `stdin-read-sync` | Used by `fs.readSync(0, …)` and prompts that read synchronously. |
| TTY | `terminal: {cols, rows}` at spawn | `process.stdout.isTTY = true`, `columns/rows` set; `setRawMode` toggles line discipline in TerminalBridge. |
| Pipes | Shell pipelines connect stdout of A to stdin of B **in the kernel** with backpressure (high-water 64 KiB). |

Line discipline (cooked mode) lives in `TerminalBridge` on the main thread: echo, backspace, Ctrl-C → SIGINT to foreground group, Ctrl-D → EOF, Ctrl-Z → SIGTSTP (P1). In raw mode bytes go straight through.

**Bounded output (kernel).** Each of a process handle's `stdout`, `stderr` and merged `output` streams keeps at most
1 MiB of *unread* bytes (`UNREAD_OUTPUT_CAP_BYTES`); when a stream is not being read, older chunks are dropped (counted,
logged at exit). A reader that keeps up never loses data. Worker-side batching copies written bytes and flushes the
other stream before switching, so stdout/stderr frames arrive in write order.

## 5. Signals

| Signal | Delivery | Default action |
|---|---|---|
| SIGINT (2) | `signal` message + ProcessControl `interruptFlag = 2` (wakes `Atomics.wait` in sync calls) | If no `process.on('SIGINT')` listener → exit 130 |
| SIGTERM (15) | `signal` message | No listener → exit 143. If listener but still alive after 2 s when sent by `kill` with `force` → SIGKILL |
| SIGKILL (9) | `worker.terminate()` immediately | exit 137, status `killed` |
| SIGWINCH (28) | `resize {cols, rows}` | updates `process.stdout.columns/rows`, emits `'resize'` |
| SIGHUP (1) | on terminal close | exit 129 if unhandled |

**Interrupt flag:** SIGINT raises `interruptFlag`; only `spawn-sync` and `stdin-read-sync` calls are abandoned with
`EINTR` (a plain fs sync call always completes, as in Node). The worker clears the flag when the `signal` message
arrives, so a SIGINT handled by a listener cannot abort a later sync call.

**Infinite loops:** a busy loop never yields, so message-based signals can't be handled. SIGKILL (terminate) always works. The terminal's Ctrl-C sends SIGINT then escalates to SIGKILL after 3 s if the process hasn't exited.

## 6. child_process mapping

| Node API | Implementation |
|---|---|
| `spawn(cmd, args, opts)` | `spawn-child` message → kernel spawns, returns pid; stdio frames routed to the parent worker; returns `ChildProcess` (EventEmitter + streams). `shell: true` ⇒ run via `sh -c`. |
| `exec(cmdline, cb)` | `spawn('sh', ['-c', cmdline])`, buffer output (maxBuffer 1 MiB default). |
| `execFile` | spawn without shell. |
| `fork(module, args)` | spawn `node module` with an IPC channel (`process.send`/`on('message')`) over a dedicated `MessagePort` pair. |
| `execSync` / `spawnSync` / `execFileSync` | SyncChannel `spawn-sync`; kernel runs child to completion and returns `{status, signal, stdout, stderr}` (chunked). Degraded → `ERR_SYNC_UNAVAILABLE`. |
| `stdio: 'inherit'` | child frames forwarded to the parent's own stdout/stderr streams. |
| `detached: true` | child not killed with parent; `unref()` removes it from the parent's event loop. |

## 7. worker_threads

`new Worker(filename, { workerData, env, argv, eval })` → kernel spawns a sibling worker with `isWorkerThread: true`,
same pid group, `threadId` incrementing from 1. `parentPort` is a `MessagePort` pair created by the kernel and
transferred to both. `SharedArrayBuffer`s in `postMessage` work natively (full mode). `isMainThread = false` inside.

## 8. Message protocol (complete)

All messages are plain objects with a `type` field. Binary data is `Uint8Array` / `ArrayBuffer` and transferred
whenever the sender no longer needs it. Every message from a worker carries `pid`.

### 8.1 Kernel → Worker
```ts
type KernelToWorker =
  | { type: 'init'; config: WorkerConfig; vfsSab?: SharedArrayBuffer; syncSab?: SharedArrayBuffer; controlSab?: SharedArrayBuffer }
  | { type: 'exec'; pid: number; ppid: number; pgid: number; command: ExecTarget; args: string[]; cwd: string;
      env: Record<string, string>; isShell: boolean; persistent: boolean; isWorkerThread: boolean;
      terminal?: { cols: number; rows: number }; snapshot?: ArrayBuffer; lazyFsPort?: MessagePort; ipcPort?: MessagePort; threadPort?: MessagePort }
  | { type: 'stdin'; data?: Uint8Array; eof?: boolean }
  | { type: 'signal'; signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGTSTP' | 'SIGCONT' }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'vfs-sync'; seq: number; paths: string[]; files?: VfsSyncFile[] }   // files: degraded mode only (07 §3.4)
  | { type: 'vfs-invalidate'; prefix: string }
  | { type: 'vfs-remap'; sab: SharedArrayBuffer; generation: number }
  | { type: 'fs-events'; watchId: number; events: Array<{ type: 'change' | 'rename'; path: string }> }
  | { type: 'http-request'; reqId: string; port: number; method: string; url: string; headers: [string, string][]; body?: Uint8Array; bodyStream?: boolean }
  | { type: 'http-request-chunk'; reqId: string; data: Uint8Array; end: boolean }
  | { type: 'ws-open'; connId: string; port: number; url: string; headers: [string, string][]; protocols: string[] }
  | { type: 'ws-message'; connId: string; data: string | Uint8Array }
  | { type: 'ws-close'; connId: string; code: number; reason: string }
  | { type: 'child-stdout' | 'child-stderr'; childPid: number; data: Uint8Array }
  | { type: 'child-exit'; childPid: number; code: number | null; signal: string | null }
  | { type: 'child-spawned'; reqId: string; childPid?: number; error?: NovaErrorJSON }
  | { type: 'npm-progress'; jobId: string; progress: InstallProgress }
  | { type: 'npm-done'; jobId: string; result?: InstallResult; error?: NovaErrorJSON }
  | { type: 'async-result'; callId: number; result?: unknown; error?: NovaErrorJSON };
```

### 8.2 Worker → Kernel
```ts
type WorkerToKernel =
  | { type: 'ready'; workerId: string; build: string }              // after init; build = worker's __NN_BUILD__ (06 §10)
  | { type: 'started'; pid: number }
  | { type: 'stdout' | 'stderr'; pid: number; data: Uint8Array }
  | { type: 'exit'; pid: number; code: number; signal?: string }
  | { type: 'shell-done'; pid: number; code: number }              // interactive shell finished a command line
  | { type: 'raw-mode'; pid: number; enabled: boolean }
  | { type: 'sync-call'; pid: number; handle: number; call: SyncCall }
  | { type: 'vfs-remap-ack'; pid: number; generation: number }   // worker switched to the compacted SharedVFS (07 §3.3); idle pool workers send pid 0
  | { type: 'async-call'; pid: number; callId: number; call: AsyncCall } // vfs-op, readdir-lazy, watch, unwatch, egress-fetch
  | { type: 'server-listen'; pid: number; port: number; host: string; kind: 'http' | 'ws' | 'net' }
  | { type: 'server-close'; pid: number; port: number }
  | { type: 'http-response-head'; pid: number; reqId: string; status: number; statusText: string; headers: [string, string][] }
  | { type: 'http-response-chunk'; pid: number; reqId: string; data: Uint8Array }
  | { type: 'http-response-end'; pid: number; reqId: string; error?: NovaErrorJSON }
  | { type: 'ws-accept'; pid: number; connId: string; protocol?: string }
  | { type: 'ws-send'; pid: number; connId: string; data: string | Uint8Array }
  | { type: 'ws-close'; pid: number; connId: string; code: number; reason: string }
  | { type: 'spawn-child'; pid: number; reqId: string; command: string; args: string[]; opts: ChildSpawnOptions }
  | { type: 'child-stdin'; pid: number; childPid: number; data?: Uint8Array; eof?: boolean }
  | { type: 'child-kill'; pid: number; childPid: number; signal: string }
  | { type: 'spawn-thread'; pid: number; reqId: string; filename: string; options: ThreadOptions }
  | { type: 'npm-install'; pid: number; jobId: string; request: InstallRequest }
  | { type: 'log'; pid: number; level: 'debug' | 'info' | 'warn' | 'error'; msg: string; data?: unknown }
  | { type: 'crash'; pid: number; error: NovaErrorJSON; recentModules: string[] };
```

### 8.3 Validation rules
1. `protocol.ts` exports `isKernelToWorker(x)` / `isWorkerToKernel(x)` guards generated from the unions (script `scripts/gen-guards.ts`). Shared payload types (`WorkerConfig`, `ExecTarget`, `SyncCall`, `AsyncCall`, `ChildSpawnOptions`, `ThreadOptions`, `InstallRequest`, `InstallProgress`, `InstallResult`) are defined in `src/shared/protocol.ts`, and `VfsOp` in `src/shared/vfs-types.ts`. Guards reject unknown keys, `__proto__`/`constructor`/`prototype` keys at any depth, and non-plain objects (ADR 0005).
2. Kernel drops messages whose `pid` does not match the worker that sent them (each worker is mapped to one pid) → logged as `protocol-violation`, worker killed.
3. Unknown `type` → dropped + logged. Never throw across the boundary.
4. Strings capped at 1 MiB, header arrays at 256 pairs, URLs at 8 KiB.

## 9. Worker bootstrap (`WorkerKernel`)

```ts
self.onmessage = (e) => {
  switch (e.data.type) {
    case 'init':  setupGlobals(e.data); attachVfs(e.data); preloadP0(); post({ type: 'ready' }); break;
    case 'exec':  runProcess(e.data); break;   // creates ScriptEngine or ShellInterpreter
    default:      router.dispatch(e.data);     // stdin, signal, http-request, ...
  }
};
```
`setupGlobals` removes/neutralises browser globals guest code should not rely on (`document` absent anyway;
`importScripts` hidden from guests; `fetch` wrapped by egress policy), installs `process`, `Buffer`, `global`,
`setImmediate`, `queueMicrotask`, and a `console` that writes to stdout/stderr frames.

## 10. Exit semantics
`EventLoopTracker` (09 §6) reports "idle" when ref'd handles = 0 and microtask queue drained. Then the worker emits
`beforeExit` (may schedule more work → loop again), then `exit` event, flushes stdio, and posts `exit`.
`process.exit(code)` skips `beforeExit`, runs `exit` listeners synchronously, flushes, posts `exit`, and then the
worker stops executing further guest code (throws an internal `ExitSignal` caught at the top level).
Persistent processes (`persistent: true`, used by the interactive shell) never auto-exit.
Exit codes set by the runtime (09 §5–§7): uncaught exception / unhandled rejection → 1; a throwing
`uncaughtException` handler → 7; invalid `node` options → 9; unsettled top-level await → 13.
