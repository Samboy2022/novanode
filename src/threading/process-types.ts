/**
 * Shared types and kernel helpers for `ProcessManager` (`05 §4.3`, `08`, `FR-4`, `FR-14.3`).
 */
import { CRASH_REPORT_LOG_LINES, PROCESS_CONTROL_BYTES } from '../shared/constants';
import { SYSTEM_ERRORS, novaError, systemError, type NovaError } from '../shared/errors';
import type { CrashReport, Logger } from '../shared/logger';
import type { NovaErrorJSON, TerminalSize } from '../shared/protocol';
import type { MemoryVolume } from '../vfs/memory-volume';
import type { WatchRegistry } from '../vfs/watchers';
import type { LazyFsServer } from './lazy-fs';
import type { ProcessControl } from './process-control';
import type { SharedVFSController } from './shared-vfs';
import type { SyncChannelController } from './sync-channel';
import type { VfsBridge } from './vfs-bridge';
import type { WorkerLike, WorkerPool } from './worker-pool';

/** Process lifecycle states (05 §4.3, §6.2). */
export type ProcessStatus = 'spawning' | 'running' | 'exiting' | 'exited' | 'killed' | 'crashed';

/** Canonical kernel process table record (05 §4.3). */
export interface ProcessRecord {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  status: ProcessStatus;
  exitCode: number | null;
  signal: string | null;
  worker: WorkerLike;
  startedAt: number;
  ports: Set<number>;
  children: Set<number>;
  isShell: boolean;
  persistent: boolean;
  isWorkerThread: boolean;
  control: Int32Array;
}

/** Options accepted by `ProcessManager.spawn` (FR-4.1, 08 §1, §3, §6). */
export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Parent PID (defaults to `KERNEL_PID` = 1 for SDK calls). */
  ppid?: number;
  /** Explicit process group ID (defaults to `pid` for top-level / shell jobs, else parent's `pgid`). */
  pgid?: number;
  /** Start a new process group (`pgid = pid`, used for shell job pipelines, 08 §1). */
  newGroup?: boolean;
  /** Detached child survives parent exit (08 §1, §6). */
  detached?: boolean;
  /**
   * Child end of a `fork` IPC channel (08 §6). Transferred to the child on `exec`; the parent end
   * is delivered with `child-spawned`.
   */
  ipcPort?: MessagePort;
  isShell?: boolean;
  /** True when the shell interpreter is resolving a command (enables step-1 shell builtins, 08 §3). */
  isShellCaller?: boolean;
  persistent?: boolean;
  isWorkerThread?: boolean;
  terminal?: TerminalSize;
}

/** Payload of `process-start`. */
export interface ProcessStartEvent {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
  args: string[];
  cwd: string;
}

/** Payload of `process-exit`. */
export interface ProcessExitEvent {
  pid: number;
  ppid: number;
  command: string;
  code: number;
  signal: string | null;
  status: 'exited' | 'killed' | 'crashed';
}

/** Options for `ProcessManager`. */
export interface ProcessManagerOptions {
  volume: MemoryVolume;
  pool: WorkerPool;
  logger: Logger;
  bridge?: VfsBridge;
  vfsController?: SharedVFSController;
  syncChannel?: SyncChannelController;
  /** Base runtime `env` overrides from `Runtime.boot({ env })`. */
  env?: Record<string, string>;
  /** Maximum concurrent active processes (default 32, FR-4.9). */
  maxProcesses?: number;
  /** Worker builtin commands to resolve (must match the worker's `WorkerKernelOptions.targets`). */
  builtinCommands?: Iterable<string>;
  /** Hook invoked on process exit so `PortRegistry` can release owned ports (02 §7.3, P4.T2.8). */
  onReleasePorts?: (pid: number) => void;
  /**
   * Shared `WatchRegistry` for `fs.watch` (S6.2 AC5). Supplying it lets several subsystems observe the
   * same volume with one registry; omitting it creates a private one.
   */
  watchRegistry?: WatchRegistry;
}

const INERT_WORKER: WorkerLike = { onmessage: null, onerror: null, postMessage() {}, terminate() {} };

/** True if `status` is non-terminal (`spawning` | `running` | `exiting`). */
export function isActiveProcess(status: ProcessStatus): boolean {
  return status === 'spawning' || status === 'running' || status === 'exiting';
}

/** Creates an inert `ProcessRecord` for synthetic immediate-exit commands (e.g. exit 127). */
export function createInertProcessRecord(init: {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  isShell: boolean;
  persistent: boolean;
  isWorkerThread: boolean;
}): ProcessRecord {
  return {
    pid: init.pid,
    ppid: init.ppid,
    pgid: init.pgid,
    command: init.command,
    args: [...init.args],
    cwd: init.cwd,
    env: init.env,
    status: 'spawning',
    exitCode: null,
    signal: null,
    worker: INERT_WORKER,
    startedAt: Date.now(),
    ports: new Set(),
    children: new Set(),
    isShell: init.isShell,
    persistent: init.persistent,
    isWorkerThread: init.isWorkerThread,
    control: new Int32Array(PROCESS_CONTROL_BYTES / 4),
  };
}

/** Opens a per-process `MessageChannel` attached to `LazyFsServer` when available. */
export function openLazyFsChannel(
  lazyServer: LazyFsServer,
  pid: number,
): { lazyWorkerPort?: MessagePort; detachLazy: (() => void) | null } {
  if (typeof MessageChannel === 'undefined') return { detachLazy: null };
  const ch = new MessageChannel();
  const detachServer = lazyServer.attach(ch.port1, pid);
  ch.port1.start?.();
  return {
    lazyWorkerPort: ch.port2,
    detachLazy: () => {
      detachServer();
      ch.port1.close();
    },
  };
}

/** True when `raw` is a plain object carrying a numeric `pid` that disagrees with `boundPid` (08 §8.3). */
export function hasSpoofedPid(raw: unknown, boundPid: number): boolean {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Object.prototype.hasOwnProperty.call(raw, '__proto__')) return false;
  const maybePid = (raw as { pid?: unknown }).pid;
  return typeof maybePid === 'number' && maybePid !== boundPid;
}

/** Builds the `ERR_PROCESS_LIMIT` (`EAGAIN`) error thrown when `activeCount >= maxProcesses`. */
export function createProcessLimitError(maxProcesses: number): NovaError & { errno: number } {
  const cause = systemError('EAGAIN', 'spawn');
  const err = novaError(
    'ERR_PROCESS_LIMIT',
    { max: maxProcesses },
    { syscall: 'spawn', details: { systemCode: 'EAGAIN', errno: SYSTEM_ERRORS.EAGAIN.errno }, cause },
  ) as NovaError & { errno: number };
  err.errno = SYSTEM_ERRORS.EAGAIN.errno;
  return err;
}

/**
 * Per-process kernel stdin buffer answering `stdin-read-sync` over SyncChannel (08 §4).
 */
export class ProcessStdinQueue {
  private readonly chunks: Uint8Array[] = [];
  private ended = false;
  private readonly waiters: Array<{
    maxBytes: number;
    resolve: (bytes: Uint8Array) => void;
    reject: (err: unknown) => void;
  }> = [];

  get eof(): boolean {
    return this.ended;
  }

  /** Appends an inbound stdin chunk, satisfying the oldest waiting `stdin-read-sync` if any. */
  push(chunk: Uint8Array): void {
    if (this.ended || chunk.byteLength === 0) return;
    const copy = chunk.slice();
    const waiter = this.waiters.shift();
    if (waiter) {
      if (copy.byteLength <= waiter.maxBytes) {
        waiter.resolve(copy);
      } else {
        waiter.resolve(copy.subarray(0, waiter.maxBytes));
        this.chunks.unshift(copy.subarray(waiter.maxBytes));
      }
    } else {
      this.chunks.push(copy);
    }
  }

  /** Marks EOF and wakes any pending sync readers with an empty buffer. */
  markEof(): boolean {
    if (this.ended) return false;
    this.ended = true;
    while (this.waiters.length > 0) this.waiters.shift()!.resolve(new Uint8Array(0));
    return true;
  }

  /** Answers a `stdin-read-sync` call immediately or returns a promise resolved on next data/EOF. */
  readSync(maxBytes: number): Uint8Array | Promise<Uint8Array> {
    const limit = Math.max(1, maxBytes);
    if (this.chunks.length > 0) {
      const head = this.chunks.shift()!;
      if (head.byteLength <= limit) return head;
      this.chunks.unshift(head.subarray(limit));
      return head.subarray(0, limit);
    }
    if (this.ended) return new Uint8Array(0);
    return new Promise<Uint8Array>((resolve, reject) => {
      this.waiters.push({ maxBytes: limit, resolve, reject });
    });
  }

  /** Rejects all waiting sync readers (e.g. `EINTR` on `SIGINT` or process exit). */
  rejectAll(err: unknown): void {
    while (this.waiters.length > 0) this.waiters.shift()!.reject(err);
  }
}

/** Builds a structured {@link CrashReport} with the last 200 log entries (FR-14.3, S4.5 AC3). */
export function buildCrashReport(
  pid: number,
  command: string,
  rawError: NovaErrorJSON,
  recentModules: readonly string[],
  rootLogger: Logger,
  processLogger: Logger,
): CrashReport {
  const activeModule = recentModules.length > 0 ? recentModules[recentModules.length - 1] : undefined;
  const crashErr = novaError(
    'ERR_WORKER_CRASHED',
    { pid, reason: rawError.message },
    { pid, details: activeModule ? { activeModule, cause: rawError } : { cause: rawError } },
  );
  processLogger.error('worker crashed', { command, activeModule, error: rawError }, pid);
  return {
    pid,
    command,
    time: Date.now(),
    error: crashErr.toJSON(),
    recentModules: [...recentModules],
    logs: rootLogger.entries(CRASH_REPORT_LOG_LINES),
  };
}

/** Queues stdin bytes for sync readers and posts them to the worker (08 §4). Ignored after EOF. */
export function sendStdin(worker: WorkerLike, queue: ProcessStdinQueue, control: ProcessControl | null, chunk: Uint8Array): void {
  if (queue.eof) return;
  queue.push(chunk);
  control?.signalStdin();
  const wireCopy = chunk.slice();
  try {
    worker.postMessage({ type: 'stdin', data: wireCopy }, [wireCopy.buffer]);
  } catch {
    // The worker may already be terminating.
  }
}

/** Marks stdin EOF once and tells the worker (Ctrl-D, 08 §4). */
export function sendStdinEof(worker: WorkerLike, queue: ProcessStdinQueue, control: ProcessControl | null): void {
  if (!queue.markEof()) return;
  control?.signalStdin();
  try {
    worker.postMessage({ type: 'stdin', eof: true });
  } catch {
    // The worker may already be terminating.
  }
}
