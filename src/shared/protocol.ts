/**
 * The complete typed message protocol (08 §8, 11 §3–§5, BUILD-PLAN P1.T4.9).
 *
 * Every message is a plain object with a `type` field. Binary data is `Uint8Array` / `ArrayBuffer`,
 * transferred when the sender no longer needs it. Validators are **generated** from this file into
 * `protocol.guards.ts` by `npm run gen:guards` (ADR 0005): keep every type inside the subset the
 * generator understands (object literals, literal unions, primitives, arrays, tuples,
 * `Record<string, string>`, `Uint8Array`, `ArrayBuffer`, `SharedArrayBuffer`, `MessagePort`, `unknown`,
 * and named types from this file, `errors.ts` or `vfs-types.ts`).
 */
import type { NovaErrorJSON } from './errors';
import type { VfsOp } from './vfs-types';

export type { NovaErrorJSON, VfsOp };

// ── Shared payload types ─────────────────────────────────────────────────────────────────────

/** Runtime mode (05 §6.1). */
export type RuntimeMode = 'full' | 'degraded';

/** Log levels used on the wire. */
export type WireLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Per-worker configuration sent once in `init` (08 §9). Never contains host secrets (16 §1). */
export interface WorkerConfig {
  instanceId: string;
  /** Build hash of the SDK; the worker reports `ERR_ARTIFACT_MISMATCH` if its own differs (06 §10). */
  build: string;
  mode: RuntimeMode;
  logLevel: WireLogLevel;
  /** Host origin, used by the egress policy to block same-origin requests (11 §8, 16 T1). */
  hostOrigin: string;
  /** Total memory budget, reported by `os.totalmem()` (10 §2). */
  memoryBudgetMb: number;
  egressProxy?: string;
  egressAllowList?: string[];
}

/** What a process runs, from `ProcessManager.resolveCommand` (08 §3). */
export interface ExecTarget {
  kind: 'node' | 'shell' | 'bin' | 'builtin';
  /** Absolute file path (node/bin), shell script, or builtin name. */
  entry: string;
}

/** Terminal size (08 §4). */
export interface TerminalSize {
  cols: number;
  rows: number;
}

/** Options for `spawn-child` / `spawn-sync` (08 §6). */
export interface ChildSpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  shell?: boolean;
  detached?: boolean;
  stdio?: 'pipe' | 'inherit' | 'ignore';
  /** Create an IPC channel (`fork`). */
  ipc?: boolean;
  terminal?: TerminalSize;
  timeoutMs?: number;
  maxBuffer?: number;
}

/** Options for `spawn-thread` (`worker_threads.Worker`, 08 §7). */
export interface ThreadOptions {
  workerData?: unknown;
  env?: Record<string, string>;
  argv?: string[];
  execArgv?: string[];
  /** `filename` is code, not a path (`new Worker(code, { eval: true })`). */
  eval?: boolean;
}

/** Install job states (05 §6.3, 12 §10). */
export type InstallStatus = 'queued' | 'resolving' | 'fetching' | 'extracting' | 'linking' | 'seeding' | 'done' | 'failed' | 'cancelled';

/** `npm install` request from the `npm` CLI worker to the kernel installer (12 §1, §11). */
export interface InstallRequest {
  cwd: string;
  /** Specs to add (`react@19`, `-D` handled by `dev`). Empty = install from package.json / lockfile. */
  packages: string[];
  dev?: boolean;
  exact?: boolean;
  optional?: boolean;
  save?: boolean;
  /** `npm ci`: lockfile required, `node_modules` wiped. */
  ci?: boolean;
  uninstall?: boolean;
  force?: boolean;
  legacyPeerDeps?: boolean;
}

/** Progress payload (12 §10). */
export interface InstallProgress {
  jobId: string;
  status: InstallStatus;
  resolved: number;
  total: number;
  fetched: number;
  fromCache: number;
  bytes: number;
  current?: string;
}

/** Final result of an install job. */
export interface InstallResult {
  added: number;
  removed: number;
  changed: number;
  durationMs: number;
  /** Packages whose lifecycle scripts were skipped (12 §8). */
  skippedScripts: string[];
  warnings: string[];
}

/** Blocking calls over SyncChannel (07 §4.2). */
export type SyncCall =
  | { kind: 'vfs-write'; path: string; data: Uint8Array; flag?: 'w' | 'a' | 'wx'; mode?: number }
  | { kind: 'vfs-op'; op: VfsOp }
  | { kind: 'spawn-sync'; command: string; args: string[]; opts: ChildSpawnOptions }
  | { kind: 'stdin-read-sync'; maxBytes: number }
  | { kind: 'watch-register'; path: string; recursive: boolean; persistent: boolean }
  | { kind: 'watch-unregister'; watchId: number }
  | { kind: 'resolve-lazy-sync'; path: string }
  /**
   * Kernel `FdTable` operations (10 §4). Descriptor **identity** must live in the kernel so an open
   * file survives `unlink`/`rename` as it does on Linux; the worker keeps the cheap read path
   * (`SharedVFSReader`, no message) and only comes here for what needs the inode.
   */
  | { kind: 'fd-open'; path: string; flags: string; mode?: number }
  | { kind: 'fd-close'; fd: number }
  /** The inode's whole content, for when the path no longer resolves (unlinked while open). */
  | { kind: 'fd-read-all'; fd: number }
  | { kind: 'fd-write'; fd: number; data: Uint8Array; position: number | null }
  | { kind: 'fd-truncate'; fd: number; len: number }
  /** The inode's current path (it changes on `rename` while open). */
  | { kind: 'fd-path'; fd: number }
  | { kind: 'fd-fstat'; fd: number };

/** Non-blocking kernel calls answered with `async-result` (08 §8.2). */
export type AsyncCall =
  | { kind: 'vfs-op'; op: VfsOp }
  | { kind: 'readdir-lazy'; path: string }
  | { kind: 'watch'; path: string; recursive: boolean; persistent: boolean }
  | { kind: 'unwatch'; watchId: number }
  | { kind: 'egress-fetch'; url: string; method: string; headers: [string, string][]; body?: Uint8Array };

/**
 * One changed path in a degraded-mode `vfs-sync` (07 §3.4, S3.5): enough for the worker to update
 * its local snapshot. `data: null` = the path was deleted. Files over 1 MiB, and files under lazy
 * dirs, are sent with `omitted: true` and no bytes (read them through the lazy FS).
 */
export interface VfsSyncFile {
  path: string;
  data: Uint8Array | null;
  kind?: 'f' | 'd' | 'l';
  mode?: number;
  mtimeMs?: number;
  inode?: number;
  size?: number;
  target?: string;
  omitted?: boolean;
}

/** `stat` data returned by the lazy FS (07 §6). */
export interface LazyStat {
  kind: 'file' | 'dir' | 'symlink' | 'chardev';
  mode: number;
  size: number;
  ino: number;
  nlink: number;
  mtimeMs: number;
  atimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
}

/** Worker `LazyFsClient` → kernel `LazyFsServer`, on the per-worker `lazyFsPort` (07 §6). */
export type LazyFsRequest =
  | { type: 'lazy-read'; id: number; path: string }
  | { type: 'lazy-stat'; id: number; path: string; follow: boolean }
  | { type: 'lazy-readdir'; id: number; path: string };

/** Kernel `LazyFsServer` → worker `LazyFsClient`. `path` is the physical path that answered. */
export type LazyFsResponse = {
  type: 'lazy-result'; id: number; path?: string; data?: Uint8Array; stat?: LazyStat;
  entries?: Array<{ name: string; kind: 'file' | 'dir' | 'symlink' | 'chardev' }>; promoted?: boolean; error?: NovaErrorJSON;
};

/** Signals delivered as messages (SIGKILL is `worker.terminate()`, 08 §5). */
export type MessageSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGTSTP' | 'SIGCONT';

// ── Kernel ↔ Process Worker (08 §8.1–§8.2) ──────────────────────────────────────────────────

/** Messages the kernel sends to a Process Worker. */
export type KernelToWorker =
  | { type: 'init'; config: WorkerConfig; vfsSab?: SharedArrayBuffer; syncSab?: SharedArrayBuffer; controlSab?: SharedArrayBuffer }
  | {
      type: 'exec'; pid: number; ppid: number; pgid: number; command: ExecTarget; args: string[]; cwd: string;
      env: Record<string, string>; isShell: boolean; persistent: boolean; isWorkerThread: boolean;
      terminal?: TerminalSize; snapshot?: ArrayBuffer; lazyFsPort?: MessagePort; ipcPort?: MessagePort; threadPort?: MessagePort;
    }
  | { type: 'stdin'; data?: Uint8Array; eof?: boolean }
  | { type: 'signal'; signal: MessageSignal }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'vfs-sync'; seq: number; paths: string[]; files?: VfsSyncFile[] }
  | { type: 'vfs-invalidate'; prefix: string }
  | { type: 'vfs-remap'; sab: SharedArrayBuffer; generation: number }
  | { type: 'fs-events'; watchId: number; events: Array<{ type: 'change' | 'rename'; path: string }> }
  | { type: 'server-listening'; reqId: string; port: number; error?: NovaErrorJSON }
  | { type: 'http-request'; reqId: string; port: number; method: string; url: string; headers: [string, string][]; body?: Uint8Array; bodyStream?: boolean }
  | { type: 'loopback-head'; reqId: string; status: number; statusText: string; headers: [string, string][] }
  | { type: 'loopback-chunk'; reqId: string; data: Uint8Array }
  | { type: 'loopback-end'; reqId: string; error?: NovaErrorJSON }
  | { type: 'http-request-chunk'; reqId: string; data: Uint8Array; end: boolean }
  | { type: 'ws-open'; connId: string; port: number; url: string; headers: [string, string][]; protocols: string[] }
  | { type: 'ws-message'; connId: string; data: string | Uint8Array }
  | { type: 'ws-close'; connId: string; code: number; reason: string }
  | { type: 'child-stdout' | 'child-stderr'; childPid: number; data: Uint8Array }
  | { type: 'child-exit'; childPid: number; code: number | null; signal: string | null }
  | { type: 'child-spawned'; reqId: string; childPid?: number; error?: NovaErrorJSON; ipcPort?: MessagePort }
  | { type: 'npm-progress'; jobId: string; progress: InstallProgress }
  | { type: 'npm-done'; jobId: string; result?: InstallResult; error?: NovaErrorJSON }
  | { type: 'async-result'; callId: number; result?: unknown; error?: NovaErrorJSON };

/** Messages a Process Worker sends to the kernel. Every one carries `pid`, except `ready`. */
export type WorkerToKernel =
  | { type: 'ready'; workerId: string; build: string }
  | { type: 'started'; pid: number }
  | { type: 'stdout' | 'stderr'; pid: number; data: Uint8Array }
  | { type: 'exit'; pid: number; code: number; signal?: string }
  | { type: 'shell-done'; pid: number; code: number }
  | { type: 'raw-mode'; pid: number; enabled: boolean }
  | { type: 'sync-call'; pid: number; handle: number; call: SyncCall }
  | { type: 'vfs-remap-ack'; pid: number; generation: number }
  | { type: 'async-call'; pid: number; callId: number; call: AsyncCall }
  | { type: 'server-listen'; pid: number; port: number; host: string; kind: 'http' | 'ws' | 'net'; reqId: string }
  | { type: 'loopback-request'; pid: number; reqId: string; port: number; method: string; url: string; headers: [string, string][]; body?: Uint8Array }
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
  | { type: 'log'; pid: number; level: WireLogLevel; msg: string; data?: unknown }
  | { type: 'crash'; pid: number; error: NovaErrorJSON; recentModules: string[] };

// ── Kernel ↔ Runtime Service Worker, over the per-tab MessagePort (11 §5) ───────────────────

/** Runtime SW → kernel `RequestProxy`. */
export type SwToKernel =
  | { type: 'proxy-request'; reqId: string; port: number; method: string; url: string; headers: [string, string][]; body?: ArrayBuffer }
  | { type: 'pause'; reqId: string; paused: boolean };

/** Kernel `RequestProxy` → Runtime SW. */
export type KernelToSw =
  | { type: 'proxy-response-head'; reqId: string; status: number; statusText: string; headers: [string, string][] }
  | { type: 'proxy-response-chunk'; reqId: string; data: Uint8Array }
  | { type: 'proxy-response-end'; reqId: string; error?: NovaErrorJSON };

// ── Relay handshake (11 §3.1–§3.2) ──────────────────────────────────────────────────────────

/** Relay page → host window (`postMessage`, target origin = host origin). */
export type RelayToHost =
  | { type: 'relay-ready'; build: string }
  | { type: 'need-port'; instanceId: string };

/** Host window → relay page. `reload` is the build-hash mismatch path (T11). */
export type HostToRelay =
  | { type: 'attach'; instanceId: string; hostOrigin: string; port: MessagePort }
  | { type: 'reload' };

/** Relay page → Runtime SW. */
export type RelayToSw =
  | { type: 'register-instance'; instanceId: string; port: MessagePort; hostOrigin?: string }
  | { type: 'keepalive' };

/** Runtime SW → relay page. */
export type SwToRelay =
  | { type: 'registered'; instanceId: string; build: string }
  | { type: 'need-port'; instanceId: string };

// ── Preview bridge ↔ host (11 §5.4, FR-12.2) ───────────────────────────────────────────────

/** Source tag on every preview bridge message (11 §5.4). */
export type PreviewSource = 'novanode-preview';

/** Preview bridge (in the preview iframe) → host window. */
export type PreviewToHost =
  | { source: PreviewSource; type: 'preview-console'; level: 'log' | 'info' | 'warn' | 'error' | 'debug'; args: string[] }
  | {
      source: PreviewSource; type: 'preview-error'; kind: 'error' | 'unhandledrejection'; message: string;
      stack?: string; file?: string; line?: number; column?: number;
    }
  | { source: PreviewSource; type: 'preview-navigate'; url: string }
  | { source: PreviewSource; type: 'preview-select'; selector: string; sourceHint?: string }
  | { source: PreviewSource; type: 'pong'; nonce: string };

/** Host window → preview bridge. */
export type HostToPreview = { type: 'ping'; nonce: string };
