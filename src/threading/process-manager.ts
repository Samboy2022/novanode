/**
 * `ProcessManager` (kernel): spawns, tracks, signals, validates and cleans up processes (08, 05
 * §4.3, §6.2; FR-4; stories S4.2, S4.3, S4.5).
 *
 * - PIDs start at 100 (`FIRST_PID`), monotonically increasing, never reused; PID 1 = kernel.
 * - Status state machine (05 §6.2): `spawning → running → exiting → exited`, `killed`, `crashed`.
 * - Every worker message is validated with `isWorkerToKernel` and checked against the bound `pid`;
 *   mismatched `pid`s log `protocol-violation` and terminate the offending worker (08 §8.3, S4.5).
 * - Crashes record a {@link CrashReport} with the last 200 log entries (FR-14.3, S4.5 AC3).
 */
import {
  CRASH_REPORT_LOG_LINES,
  FIRST_PID,
  KERNEL_PID,
  MAX_PROCESSES,
  PROCESS_CONTROL_BYTES,
  SIGINT_ESCALATE_MS,
  SIGTERM_GRACE_MS,
  SNAPSHOT_EXCLUDES,
} from '../shared/constants';
import { utf8Encode } from '../shared/encoding';
import { SYSTEM_ERRORS, novaError, systemError, type NovaError } from '../shared/errors';
import type { CrashReport, Logger } from '../shared/logger';
import { posix } from '../shared/path';
import { isWorkerToKernel } from '../shared/protocol.guards';
import type {
  ExecTarget,
  KernelToWorker,
  NovaErrorJSON,
  TerminalSize,
  WorkerToKernel,
} from '../shared/protocol';
import { encodeSnapshot } from '../vfs/binary-snapshot';
import { FdTable } from '../vfs/fd-table';
import type { MemoryVolume, Unsubscribe } from '../vfs/memory-volume';
import { buildProcessEnv, resolveCommand } from './command-resolver';
import {
  createProcessStdio,
  type KillOptions,
  type ProcessSignal,
  type ProcessStdioController,
  type SpawnedProcess,
} from './kernel-pipe';
import { LazyFsServer } from './lazy-fs';
import type { ProcessControl } from './process-control';
import type { SharedVFSController } from './shared-vfs';
import type { SyncChannelController, SyncHandlers } from './sync-channel';
import type { VfsBridge } from './vfs-bridge';
import type { PooledWorker, WorkerLike, WorkerPool } from './worker-pool';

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

/** Options accepted by {@link ProcessManager.spawn} (FR-4.1, 08 §1, §3, §6). */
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

type EventMap = {
  'process-start': ProcessStartEvent;
  'process-exit': ProcessExitEvent;
  'process-crash': CrashReport;
};

interface ManagedEntry {
  record: ProcessRecord;
  pooled: PooledWorker | null;
  controlObj: ProcessControl | null;
  stdio: ProcessStdioController;
  fds: FdTable;
  detached: boolean;
  detachLazy: (() => void) | null;
  escalationTimer: ReturnType<typeof setTimeout> | null;
  stdinChunks: Uint8Array[];
  stdinEof: boolean;
  stdinWaiters: Array<{ maxBytes: number; resolve: (bytes: Uint8Array) => void; reject: (err: unknown) => void }>;
}

const INERT_WORKER: WorkerLike = {
  onmessage: null,
  onerror: null,
  postMessage() {},
  terminate() {},
};

const MAX_STORED_CRASH_REPORTS = 50;

/** Options for {@link ProcessManager}. */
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
  /** Hook invoked on process exit so `PortRegistry` can release owned ports (02 §7.3, P4.T2.8). */
  onReleasePorts?: (pid: number) => void;
}

/**
 * Kernel process table, spawner, signal router and worker protocol guardian (08).
 */
export class ProcessManager {
  readonly maxProcesses: number;
  /** Optional observer hook for diagnostics and batching tests (S4.2 AC5). */
  onWorkerFrame?: (pid: number, msg: WorkerToKernel) => void;

  private readonly volume: MemoryVolume;
  private readonly pool: WorkerPool;
  private readonly rootLogger: Logger;
  private readonly log: Logger;
  private readonly bridge: VfsBridge | undefined;
  private readonly vfsController: SharedVFSController | undefined;
  private readonly syncChannel: SyncChannelController | undefined;
  private readonly lazyServer: LazyFsServer;
  private readonly baseEnv: Record<string, string>;
  private readonly onReleasePorts: ((pid: number) => void) | undefined;

  private nextPid = FIRST_PID;
  private readonly entries = new Map<number, ManagedEntry>();
  private readonly crashes: CrashReport[] = [];
  private readonly listeners: { [K in keyof EventMap]: Set<(e: EventMap[K]) => void> } = {
    'process-start': new Set(),
    'process-exit': new Set(),
    'process-crash': new Set(),
  };
  private disposed = false;

  constructor(opts: ProcessManagerOptions) {
    const max = opts.maxProcesses ?? MAX_PROCESSES;
    if (!Number.isInteger(max) || max < 1) throw new RangeError('maxProcesses must be a positive integer');
    this.maxProcesses = max;
    this.volume = opts.volume;
    this.pool = opts.pool;
    this.rootLogger = opts.logger;
    this.log = opts.logger.child('process');
    this.bridge = opts.bridge;
    this.vfsController = opts.vfsController;
    this.syncChannel = opts.syncChannel;
    this.lazyServer = new LazyFsServer({ volume: opts.volume, logger: opts.logger, controller: opts.vfsController });
    this.baseEnv = { ...(opts.env ?? {}) };
    this.onReleasePorts = opts.onReleasePorts;
  }

  /** Number of currently non-terminal (`spawning` | `running` | `exiting`) processes. */
  get activeCount(): number {
    let n = 0;
    for (const { record } of this.entries.values()) {
      if (this.isActive(record.status)) n++;
    }
    return n;
  }

  private isActive(status: ProcessStatus): boolean {
    return status === 'spawning' || status === 'running' || status === 'exiting';
  }

  /** Subscribes to `process-start`, `process-exit` or `process-crash`. */
  on<K extends keyof EventMap>(event: K, listener: (payload: EventMap[K]) => void): Unsubscribe {
    const set = this.listeners[event];
    set.add(listener);
    return () => set.delete(listener);
  }

  private emit<K extends keyof EventMap>(event: K, payload: EventMap[K]): void {
    for (const fn of this.listeners[event]) {
      try {
        fn(payload);
      } catch (e) {
        this.log.error('process listener threw', { event, error: String(e) });
      }
    }
  }

  /** Looks up a process record by PID. */
  get(pid: number): ProcessRecord | undefined {
    return this.entries.get(pid)?.record;
  }

  /** Lists all recorded processes (active and exited). */
  list(): ProcessRecord[] {
    return [...this.entries.values()].map((e) => e.record);
  }

  /** Returns the kernel `FdTable` for an active process, or `undefined` after exit. */
  fdTable(pid: number): FdTable | undefined {
    const entry = this.entries.get(pid);
    return entry && this.isActive(entry.record.status) ? entry.fds : undefined;
  }

  /** Stored worker crash reports (most recent last, FR-14.3, S4.5 AC3). */
  crashReports(): readonly CrashReport[] {
    return this.crashes;
  }

  /** Resolves a command name against the volume using 08 §3 order. */
  resolveCommand(command: string, opts?: { cwd?: string; env?: Record<string, string>; isShellCaller?: boolean }): ExecTarget | null {
    const cwd = posix.resolve('/project', opts?.cwd ?? '/project');
    const env = buildProcessEnv(this.baseEnv, undefined, opts?.env);
    return resolveCommand(this.volume, command, { cwd, env, isShellCaller: opts?.isShellCaller });
  }

  /** SyncChannel handlers owned by `ProcessManager` (`stdin-read-sync`). */
  createSyncHandlers(): SyncHandlers {
    return {
      'stdin-read-sync': (call, { pid }) => this.readStdinSync(pid, call.maxBytes),
    };
  }

  /**
   * Spawns a new process (08 §3, FR-4.1). Validates `cwd` (`ENOENT` / `ENOTDIR`) and the active
   * process cap (`ERR_PROCESS_LIMIT` / `EAGAIN`) before allocating a PID.
   */
  async spawn(command: string, args: readonly string[] = [], opts: SpawnOptions = {}): Promise<SpawnedProcess> {
    if (this.disposed) throw novaError('ERR_INTERNAL', { detail: 'ProcessManager is disposed' });
    if (this.activeCount >= this.maxProcesses) throw this.processLimitError();

    const ppid = opts.ppid ?? KERNEL_PID;
    const parent = ppid !== KERNEL_PID ? this.entries.get(ppid)?.record : undefined;
    const cwd = posix.resolve(parent?.cwd ?? '/project', opts.cwd ?? parent?.cwd ?? '/project');
    this.verifyCwd(cwd);

    const env = buildProcessEnv(this.baseEnv, parent?.env, opts.env);
    const resolved = resolveCommand(this.volume, command, {
      cwd,
      env,
      isShellCaller: opts.isShellCaller,
    });

    const pid = this.nextPid++;
    const pgid = opts.pgid ?? (opts.newGroup || !parent ? pid : parent.pgid);
    const isShell = opts.isShell ?? resolved?.kind === 'shell';
    const persistent = opts.persistent ?? false;
    const isWorkerThread = opts.isWorkerThread ?? false;

    const stdio = createProcessStdio({
      pid,
      onStdinData: (chunk) => this.deliverStdin(pid, chunk),
      onStdinEof: () => this.deliverStdinEof(pid),
      onKill: (sig, killOpts) => this.kill(pid, sig, killOpts),
      onResize: (cols, rows) => this.resize(pid, cols, rows),
    });

    const fds = new FdTable(this.volume, { pid, uid: 1000, umask: 0o022, cwd });

    // Unknown command → exit 127 with `sh: <cmd>: command not found\n` on stderr without wasting a worker (S4.2 AC3).
    if (resolved === null) {
      const record: ProcessRecord = {
        pid,
        ppid,
        pgid,
        command,
        args: [...args],
        cwd,
        env,
        status: 'spawning',
        exitCode: null,
        signal: null,
        worker: INERT_WORKER,
        startedAt: Date.now(),
        ports: new Set(),
        children: new Set(),
        isShell,
        persistent,
        isWorkerThread,
        control: new Int32Array(PROCESS_CONTROL_BYTES / 4),
      };
      const entry: ManagedEntry = {
        record,
        pooled: null,
        controlObj: null,
        stdio,
        fds,
        detached: opts.detached ?? false,
        detachLazy: null,
        escalationTimer: null,
        stdinChunks: [],
        stdinEof: false,
        stdinWaiters: [],
      };
      this.entries.set(pid, entry);
      parent?.children.add(pid);
      queueMicrotask(() => {
        if (!this.isActive(record.status)) return;
        record.status = 'running';
        this.emit('process-start', { pid, ppid, pgid, command, args: [...args], cwd });
        stdio.pushStderr(utf8Encode(`sh: ${command}: command not found\n`));
        record.status = 'exiting';
        this.finalizeProcess(entry, 'exited', 127, null);
      });
      return stdio.handle;
    }

    const pooled = await this.pool.acquire();
    if (opts.terminal && pooled.control) {
      pooled.control.resize(opts.terminal.cols, opts.terminal.rows);
    }

    const record: ProcessRecord = {
      pid,
      ppid,
      pgid,
      command,
      args: [...args],
      cwd,
      env,
      status: 'spawning',
      exitCode: null,
      signal: null,
      worker: pooled.worker,
      startedAt: Date.now(),
      ports: new Set(),
      children: new Set(),
      isShell,
      persistent,
      isWorkerThread,
      control: pooled.controlView,
    };

    let lazyWorkerPort: MessagePort | undefined;
    let detachLazy: (() => void) | null = null;
    if (typeof MessageChannel !== 'undefined') {
      const ch = new MessageChannel();
      const detachServer = this.lazyServer.attach(ch.port1, pid);
      ch.port1.start?.();
      lazyWorkerPort = ch.port2;
      detachLazy = () => {
        detachServer();
        ch.port1.close();
      };
    }

    const entry: ManagedEntry = {
      record,
      pooled,
      controlObj: pooled.control,
      stdio,
      fds,
      detached: opts.detached ?? false,
      detachLazy,
      escalationTimer: null,
      stdinChunks: [],
      stdinEof: false,
      stdinWaiters: [],
    };
    this.entries.set(pid, entry);
    parent?.children.add(pid);

    this.bridge?.addWorker(pid, pooled.worker);
    pooled.worker.onmessage = (e: MessageEvent) => this.onWorkerMessage(pid, e.data);
    pooled.worker.onerror = (e: ErrorEvent) => {
      e.preventDefault?.();
      this.handleWorkerCrash(
        entry,
        { code: 'ERR_WORKER_CRASHED', message: e.message || 'Uncaught worker error' },
        [],
      );
    };

    const transfer: Transferable[] = [];
    const execMsg: Extract<KernelToWorker, { type: 'exec' }> = {
      type: 'exec',
      pid,
      ppid,
      pgid,
      command: resolved,
      args: [...args],
      cwd,
      env,
      isShell,
      persistent,
      isWorkerThread,
    };
    if (opts.terminal) execMsg.terminal = opts.terminal;
    if (lazyWorkerPort) {
      execMsg.lazyFsPort = lazyWorkerPort;
      transfer.push(lazyWorkerPort);
    }
    if (!this.vfsController) {
      const snap = encodeSnapshot(this.volume, { exclude: [...SNAPSHOT_EXCLUDES] });
      execMsg.snapshot = snap;
      transfer.push(snap);
    }

    this.log.info('spawning process', { pid, ppid, pgid, command, target: resolved }, pid);
    pooled.worker.postMessage(execMsg, transfer);
    return stdio.handle;
  }

  /**
   * Validates and handles one inbound message from the worker bound to `boundPid` (08 §8.3, S4.5).
   * Never throws across the boundary.
   */
  onWorkerMessage(boundPid: number, raw: unknown): void {
    try {
      const entry = this.entries.get(boundPid);
      if (!entry || !this.isActive(entry.record.status)) return;

      // Check for spoofed / mismatched `pid` even before full schema pass if plain object carries numeric `pid`.
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        const proto = Object.getPrototypeOf(raw);
        if ((proto === Object.prototype || proto === null) && !Object.prototype.hasOwnProperty.call(raw, '__proto__')) {
          const maybePid = (raw as { pid?: unknown }).pid;
          if (typeof maybePid === 'number' && maybePid !== boundPid) {
            this.log.warn(
              'protocol-violation: worker sent mismatched pid; killing worker',
              { expectedPid: boundPid, receivedPid: maybePid, type: (raw as { type?: unknown }).type },
              boundPid,
            );
            this.kill(boundPid, 'SIGKILL');
            return;
          }
        }
      }

      if (!isWorkerToKernel(raw)) {
        const rawType = raw !== null && typeof raw === 'object' ? (raw as { type?: unknown }).type : typeof raw;
        this.log.warn('protocol-violation: invalid worker message dropped', { pid: boundPid, type: rawType }, boundPid);
        return;
      }

      if (raw.type === 'ready') {
        this.log.warn('protocol-violation: unexpected ready from active process dropped', { pid: boundPid }, boundPid);
        return;
      }

      if (raw.pid !== boundPid) {
        this.log.warn(
          'protocol-violation: worker sent mismatched pid; killing worker',
          { expectedPid: boundPid, receivedPid: raw.pid, type: raw.type },
          boundPid,
        );
        this.kill(boundPid, 'SIGKILL');
        return;
      }

      this.onWorkerFrame?.(boundPid, raw);
      this.dispatchValidMessage(entry, raw);
    } catch (e) {
      this.log.error('onWorkerMessage boundary caught unexpected error', { pid: boundPid, error: String(e) }, boundPid);
    }
  }

  private dispatchValidMessage(entry: ManagedEntry, msg: Exclude<WorkerToKernel, { type: 'ready' }>): void {
    const { record, stdio } = entry;
    switch (msg.type) {
      case 'started':
        if (record.status === 'spawning') {
          record.status = 'running';
          this.emit('process-start', {
            pid: record.pid,
            ppid: record.ppid,
            pgid: record.pgid,
            command: record.command,
            args: [...record.args],
            cwd: record.cwd,
          });
        }
        break;
      case 'stdout':
        stdio.pushStdout(msg.data);
        break;
      case 'stderr':
        stdio.pushStderr(msg.data);
        break;
      case 'exit':
        record.status = 'exiting';
        this.finalizeProcess(entry, 'exited', msg.code, msg.signal ?? null);
        break;
      case 'sync-call':
        if (this.syncChannel) void this.syncChannel.handle(msg);
        break;
      case 'vfs-remap-ack':
        this.bridge?.ackRemap(msg.generation);
        break;
      case 'log':
        this.log.log(msg.level, msg.msg, msg.data, record.pid);
        break;
      case 'crash':
        this.handleWorkerCrash(entry, msg.error, msg.recentModules);
        break;
      default:
        // Phase 6–9 messages (server-listen, spawn-child, npm-install, raw-mode, …) hook here.
        this.log.debug('unhandled worker message in Phase 4', { type: msg.type }, record.pid);
        break;
    }
  }

  /**
   * Sends a signal to `pid` (08 §5, S4.3).
   * - `SIGKILL`: immediate `worker.terminate()`, exit code `137`, status `'killed'`.
   * - `SIGINT`: sets `ProcessControl.interruptFlag = 2` + `Atomics.notify`, wakes sync slots, posts `signal`.
   * - `SIGTERM` / `SIGHUP`: posts `signal`; optional `force` / `escalateAfterMs` escalates to `SIGKILL`.
   * - `SIGWINCH`: re-sends current terminal dimensions via `resize`.
   */
  kill(pid: number, signal: ProcessSignal = 'SIGTERM', opts: KillOptions = {}): boolean {
    const entry = this.entries.get(pid);
    if (!entry || !this.isActive(entry.record.status)) return false;

    if (signal === 'SIGKILL') {
      this.log.info('killing process with SIGKILL', { pid }, pid);
      this.finalizeProcess(entry, 'killed', 137, 'SIGKILL');
      return true;
    }

    if (signal === 'SIGWINCH') {
      const cols = entry.controlObj?.cols ?? 80;
      const rows = entry.controlObj?.rows ?? 24;
      this.resize(pid, cols, rows);
      return true;
    }

    if (signal === 'SIGINT') {
      entry.controlObj?.interrupt(2);
      this.syncChannel?.wakePendingSlots();
      this.rejectStdinWaiters(entry, systemError('EINTR', 'read'));
    }

    try {
      entry.record.worker.postMessage({ type: 'signal', signal });
    } catch {
      // Worker may already be terminating.
    }

    const escalateMs =
      opts.escalateAfterMs ??
      (opts.force ? (signal === 'SIGINT' ? SIGINT_ESCALATE_MS : SIGTERM_GRACE_MS) : undefined);

    if (escalateMs !== undefined && entry.escalationTimer === null) {
      entry.escalationTimer = setTimeout(() => {
        entry.escalationTimer = null;
        if (this.isActive(entry.record.status)) {
          this.log.info('signal timed out; escalating to SIGKILL', { pid, from: signal, afterMs: escalateMs }, pid);
          this.kill(pid, 'SIGKILL');
        }
      }, escalateMs);
    }
    return true;
  }

  /** Sends `signal` to every active process in process group `pgid` (08 §1, P4.T3.4). */
  killGroup(pgid: number, signal: ProcessSignal = 'SIGINT', opts: KillOptions = {}): number {
    let count = 0;
    for (const { record } of this.entries.values()) {
      if (record.pgid === pgid && this.isActive(record.status)) {
        if (this.kill(record.pid, signal, opts)) count++;
      }
    }
    return count;
  }

  /** Updates terminal dimensions in `ProcessControl` and posts `resize` (`SIGWINCH`, 08 §5). */
  resize(pid: number, cols: number, rows: number): void {
    const entry = this.entries.get(pid);
    if (!entry || !this.isActive(entry.record.status)) return;
    entry.controlObj?.resize(cols, rows);
    try {
      entry.record.worker.postMessage({ type: 'resize', cols, rows });
    } catch {
      // Ignore.
    }
  }

  private deliverStdin(pid: number, chunk: Uint8Array): void {
    const entry = this.entries.get(pid);
    if (!entry || !this.isActive(entry.record.status) || entry.stdinEof) return;
    const copy = chunk.slice();
    const waiter = entry.stdinWaiters.shift();
    if (waiter) {
      if (copy.byteLength <= waiter.maxBytes) {
        waiter.resolve(copy);
      } else {
        waiter.resolve(copy.subarray(0, waiter.maxBytes));
        entry.stdinChunks.unshift(copy.subarray(waiter.maxBytes));
      }
    } else {
      entry.stdinChunks.push(copy);
    }
    entry.controlObj?.signalStdin();
    const wireCopy = chunk.slice();
    try {
      entry.record.worker.postMessage({ type: 'stdin', data: wireCopy }, [wireCopy.buffer]);
    } catch {
      // Ignore.
    }
  }

  private deliverStdinEof(pid: number): void {
    const entry = this.entries.get(pid);
    if (!entry || !this.isActive(entry.record.status) || entry.stdinEof) return;
    entry.stdinEof = true;
    while (entry.stdinWaiters.length > 0) {
      entry.stdinWaiters.shift()!.resolve(new Uint8Array(0));
    }
    entry.controlObj?.signalStdin();
    try {
      entry.record.worker.postMessage({ type: 'stdin', eof: true });
    } catch {
      // Ignore.
    }
  }

  private readStdinSync(pid: number, maxBytes: number): Uint8Array | Promise<Uint8Array> {
    const entry = this.entries.get(pid);
    if (!entry || !this.isActive(entry.record.status)) return new Uint8Array(0);
    const limit = Math.max(1, maxBytes);
    if (entry.stdinChunks.length > 0) {
      const head = entry.stdinChunks.shift()!;
      if (head.byteLength <= limit) return head;
      entry.stdinChunks.unshift(head.subarray(limit));
      return head.subarray(0, limit);
    }
    if (entry.stdinEof) return new Uint8Array(0);
    return new Promise<Uint8Array>((resolve, reject) => {
      entry.stdinWaiters.push({ maxBytes: limit, resolve, reject });
    });
  }

  private rejectStdinWaiters(entry: ManagedEntry, err: unknown): void {
    while (entry.stdinWaiters.length > 0) entry.stdinWaiters.shift()!.reject(err);
  }

  private handleWorkerCrash(entry: ManagedEntry, rawError: NovaErrorJSON, recentModules: string[]): void {
    if (!this.isActive(entry.record.status)) return;
    const { pid, command } = entry.record;
    const activeModule = recentModules.length > 0 ? recentModules[recentModules.length - 1] : undefined;
    const crashErr = novaError(
      'ERR_WORKER_CRASHED',
      { pid, reason: rawError.message },
      {
        pid,
        details: activeModule ? { activeModule, cause: rawError } : { cause: rawError },
      },
    );
    this.log.error('worker crashed', { command, activeModule, error: rawError }, pid);
    const report: CrashReport = {
      pid,
      command,
      time: Date.now(),
      error: crashErr.toJSON(),
      recentModules: [...recentModules],
      logs: this.rootLogger.entries(CRASH_REPORT_LOG_LINES),
    };
    this.crashes.push(report);
    if (this.crashes.length > MAX_STORED_CRASH_REPORTS) this.crashes.shift();
    this.emit('process-crash', report);
    this.finalizeProcess(entry, 'crashed', 1, null);
  }

  private finalizeProcess(
    entry: ManagedEntry,
    terminalStatus: 'exited' | 'killed' | 'crashed',
    exitCode: number,
    signal: string | null,
  ): void {
    const { record } = entry;
    if (record.status === 'exited' || record.status === 'killed' || record.status === 'crashed') return;

    if (entry.escalationTimer !== null) {
      clearTimeout(entry.escalationTimer);
      entry.escalationTimer = null;
    }

    record.status = terminalStatus;
    record.exitCode = exitCode;
    record.signal = signal;

    // 1. Close virtual ports owned by this PID (02 §7.3, P4.T2.8).
    if (record.ports.size > 0 || this.onReleasePorts) {
      record.ports.clear();
      this.onReleasePorts?.(record.pid);
    }

    // 2. Kill non-detached children (08 §1, §6, P4.T2.8). If the parent exited due to a
    //    graceful signal (e.g. Ctrl-C SIGINT to a process group), propagate that signal with
    //    forced escalation so children finish their own signal exit cleanly without leaking.
    const childKillSignal: ProcessSignal =
      terminalStatus === 'exited' && (signal === 'SIGINT' || signal === 'SIGTERM' || signal === 'SIGHUP')
        ? signal
        : 'SIGKILL';
    for (const childPid of [...record.children]) {
      const childEntry = this.entries.get(childPid);
      if (childEntry && !childEntry.detached && this.isActive(childEntry.record.status)) {
        this.kill(childPid, childKillSignal, { force: true });
      }
    }

    // 3. Free open file descriptors and detach lazy FS / VfsBridge.
    entry.fds.closeAll();
    entry.detachLazy?.();
    entry.detachLazy = null;
    this.bridge?.removeWorker(record.pid);
    this.rejectStdinWaiters(entry, systemError('EINTR', 'read'));

    // 4. Terminate single-use worker and refill pool (NFR-4, P4.T2.8).
    if (entry.pooled) {
      this.pool.discard(entry.pooled);
      entry.pooled = null;
    }

    // Remove finished entry's fdTable lookup while keeping ProcessRecord in `entries`?
    // Keep `record` accessible via `get(pid)` / `list()`, clear `fds` reference via closed marker.
    entry.stdio.finish(exitCode);
    this.log.info('process exited', { status: terminalStatus, code: exitCode, signal }, record.pid);
    this.emit('process-exit', {
      pid: record.pid,
      ppid: record.ppid,
      command: record.command,
      code: exitCode,
      signal,
      status: terminalStatus,
    });
  }

  private verifyCwd(cwd: string): void {
    const st = this.volume.stat(cwd, { follow: true });
    if (st.kind !== 'dir') throw systemError('ENOTDIR', 'spawn', cwd);
  }

  private processLimitError(): NovaError & { errno: number } {
    const cause = systemError('EAGAIN', 'spawn');
    const err = novaError(
      'ERR_PROCESS_LIMIT',
      { max: this.maxProcesses },
      {
        syscall: 'spawn',
        details: { systemCode: 'EAGAIN', errno: SYSTEM_ERRORS.EAGAIN.errno },
        cause,
      },
    ) as NovaError & { errno: number };
    err.errno = SYSTEM_ERRORS.EAGAIN.errno;
    return err;
  }

  /** Kills all active processes and disposes the underlying `WorkerPool`. */
  dispose(): void {
    this.disposed = true;
    for (const { record } of this.entries.values()) {
      if (this.isActive(record.status)) this.kill(record.pid, 'SIGKILL');
    }
    this.pool.dispose();
  }
}
