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
  FIRST_PID, KERNEL_PID, MAX_PROCESSES, SIGINT_ESCALATE_MS, SIGTERM_GRACE_MS, SNAPSHOT_EXCLUDES,
} from '../shared/constants';
import { utf8Encode } from '../shared/encoding';
import { errorToJSON, novaError, systemError } from '../shared/errors';
import type { CrashReport, Logger } from '../shared/logger';
import { posix } from '../shared/path';
import { isWorkerToKernel } from '../shared/protocol.guards';
import type { ChildSpawnOptions, ExecTarget, KernelToWorker, NovaErrorJSON, WorkerToKernel } from '../shared/protocol';
import { encodeSnapshot } from '../vfs/binary-snapshot';
import { FdTable } from '../vfs/fd-table';
import { WatchRegistry } from '../vfs/watchers';
import type { MemoryVolume, Unsubscribe } from '../vfs/memory-volume';
import { buildProcessEnv, resolveCommand } from './command-resolver';
import { createProcessStdio, type KillOptions, type ProcessSignal, type ProcessStdioController, type SpawnedProcess } from './kernel-pipe';
import { LazyFsServer } from './lazy-fs';
import type { WorkerLike } from './worker-pool';
import { HttpKernel } from '../network/http-kernel';
import { WatchManager } from './watch-manager';
import type { ProcessControl } from './process-control';
import {
  ProcessStdinQueue, buildCrashReport, createInertProcessRecord, createProcessLimitError, hasSpoofedPid, isActiveProcess,
  openLazyFsChannel, sendStdin, sendStdinEof, type ProcessExitEvent, type ProcessManagerOptions, type ProcessRecord, type ProcessStartEvent,
  type ProcessStatus, type SpawnOptions,
} from './process-types';
import type { SharedVFSController } from './shared-vfs';
import type { SyncChannelController, SyncHandlers } from './sync-channel';
import type { VfsBridge } from './vfs-bridge';
import type { PooledWorker, WorkerPool } from './worker-pool';

export type { ProcessExitEvent, ProcessManagerOptions, ProcessRecord, ProcessStartEvent, ProcessStatus, SpawnOptions };

type EventMap = { 'process-start': ProcessStartEvent; 'process-exit': ProcessExitEvent; 'process-crash': CrashReport };

interface ManagedEntry {
  record: ProcessRecord;
  pooled: PooledWorker | null;
  controlObj: ProcessControl | null;
  stdio: ProcessStdioController;
  fds: FdTable;
  detached: boolean;
  detachLazy: (() => void) | null;
  escalationTimer: ReturnType<typeof setTimeout> | null;
  stdinQueue: ProcessStdinQueue;
}

const MAX_STORED_CRASH_REPORTS = 50;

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
  /** Kernel-side `fs.watch` bookkeeping (S6.2 AC5). */
  private readonly watchManager: WatchManager;
  private readonly baseEnv: Record<string, string>;
  private readonly onReleasePorts: ((pid: number) => void) | undefined;
  private readonly httpKernel: HttpKernel;
  private readonly builtinCommands: ReadonlySet<string>;

  private nextPid = FIRST_PID;
  /** Spawns that passed the limit check but are still awaiting a worker (counted toward the cap). */
  private pendingSpawns = 0;
  private readonly entries = new Map<number, ManagedEntry>();
  /**
   * Children spawned through `child_process` (S4.4), keyed by child pid with their parent's pid so a
   * dying parent can take its non-detached children with it (08 §6 AC3).
   */
  private readonly childParents = new Map<number, { parentPid: number; reqId: string; detached: boolean }>();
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
    this.watchManager = new WatchManager({
      volume: opts.volume,
      registry: opts.watchRegistry ?? new WatchRegistry(opts.volume, { logger: opts.logger }),
      logger: opts.logger,
    });
    this.baseEnv = { ...(opts.env ?? {}) };
    this.onReleasePorts = opts.onReleasePorts;
    this.builtinCommands = new Set(opts.builtinCommands ?? []);
    this.httpKernel = new HttpKernel({
      post: (pid, msg) => this.postTo(this.entries.get(pid)?.record.worker, msg),
    });
  }

  /** Virtual ports claimed by guest `listen` (S7.1, 11 §7). */
  get ports(): HttpKernel['ports'] {
    return this.httpKernel.ports;
  }

  /** In-kernel HTTP router, shared with `RequestProxy` (S7.3). */
  get http(): HttpKernel {
    return this.httpKernel;
  }

  /** Appends text to a live process's stderr (the preview URL line, P7.T7). */
  writeStderr(pid: number, text: string): void {
    this.entries.get(pid)?.stdio.pushStderr(utf8Encode(text));
  }

  /** Posts a kernel frame to the worker running `pid`. */
  postToProcess(pid: number, msg: KernelToWorker): void {
    this.postTo(this.entries.get(pid)?.record.worker, msg);
  }

  /** Number of currently non-terminal (`spawning` | `running` | `exiting`) processes. */
  get activeCount(): number {
    let n = 0;
    for (const { record } of this.entries.values()) if (isActiveProcess(record.status)) n++;
    return n;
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

  /** Live `fs.watch` count for a process (diagnostics, S6.2 AC5). */
  watchCount(pid: number): number {
    return this.watchManager.countFor(pid);
  }

  /** Returns the kernel `FdTable` for an active process, or `undefined` after exit. */
  fdTable(pid: number): FdTable | undefined {
    const entry = this.entries.get(pid);
    return entry && isActiveProcess(entry.record.status) ? entry.fds : undefined;
  }

  /** Stored worker crash reports (most recent last, FR-14.3, S4.5 AC3). */
  crashReports(): readonly CrashReport[] {
    return this.crashes;
  }

  /** Resolves a command name against the volume using 08 §3 order. */
  resolveCommand(command: string, opts?: { cwd?: string; env?: Record<string, string>; isShellCaller?: boolean }): ExecTarget | null {
    const cwd = posix.resolve('/project', opts?.cwd ?? '/project');
    const env = buildProcessEnv(this.baseEnv, undefined, opts?.env);
    return resolveCommand(this.volume, command, { cwd, env, isShellCaller: opts?.isShellCaller, builtinCommands: this.builtinCommands });
  }

  /**
   * SyncChannel handlers owned by `ProcessManager`.
   *
   * These are the calls that need per-process kernel state: `stdin-read-sync` (this process's stdin
   * queue) and the `fd-*` family (this process's `FdTable`). Descriptor identity must live here so an
   * open file survives `unlink`/`rename` as it does on Linux (10 §4).
   */
  createSyncHandlers(): SyncHandlers {
    /** The caller's descriptor table, or `EBADF` if the process has none. */
    const table = (pid: number): FdTable => {
      const fds = this.fdTable(pid);
      if (!fds) throw systemError('EBADF', 'fd');
      return fds;
    };
    return {
      /**
       * `spawn-sync` (08 §6): run a child to completion and return its buffered output.
       *
       * The worker is blocked inside `Atomics.wait` for the duration, which is exactly Node's
       * `execSync` contract. `SyncChannelClient` polls `interruptFlag` so Ctrl-C abandons it with
       * `EINTR`.
       */
      'spawn-sync': async (call, { pid }) => {
        const spawned = await this.spawn(call.command, call.args, {
          ppid: pid,
          ...(call.opts.cwd === undefined ? {} : { cwd: call.opts.cwd }),
          ...(call.opts.env === undefined ? {} : { env: call.opts.env }),
          ...(call.opts.detached === undefined ? {} : { detached: call.opts.detached }),
        });
        // Drain both streams concurrently: awaiting one before reading the other would deadlock a
        // child that fills the other's pipe buffer.
        const [out, err] = await Promise.all([drain(spawned.stdout), drain(spawned.stderr)]);
        const code = await spawned.exit;
        // The reply is JSON (07 §4). A `Uint8Array` would stringify as `{"0":..}` and come back
        // empty, so the bytes travel as a number array.
        return { code, stdout: [...out], stderr: [...err] };
      },
      'stdin-read-sync': (call, { pid }) => {
        const entry = this.entries.get(pid);
        return entry && isActiveProcess(entry.record.status) ? entry.stdinQueue.readSync(call.maxBytes) : new Uint8Array(0);
      },
      /**
       * `fs.watch`: registers and returns the id. Changes arrive later as `fs-events`, so the call
       * itself only blocks for the duration of the path lookup.
       */
      'watch-register': (call, { pid }) => {
        const entry = this.entries.get(pid);
        if (!entry) throw systemError('EBADF', 'watch', call.path);
        WatchManager.assertExists(this.volume, call.path);
        const watchId = this.watchManager.register(pid, call.path, call.recursive, call.persistent, entry.record.worker);
        return { watchId };
      },
      'watch-unregister': (call, { pid }) => {
        this.watchManager.unregister(pid, call.watchId);
        return { ok: true };
      },
      'fd-open': (call, { pid }) => ({ fd: table(pid).open(call.path, call.flags as never, call.mode) }),
      'fd-close': (call, { pid }) => {
        table(pid).close(call.fd);
        return { ok: true };
      },
      'fd-read-all': (call, { pid }) => table(pid).readAll(call.fd),
      'fd-write': (call, { pid }) => ({ written: table(pid).write(call.fd, call.data, call.position) }),
      'fd-truncate': (call, { pid }) => {
        table(pid).truncate(call.fd, call.len);
        return { ok: true };
      },
      'fd-fstat': (call, { pid }) => table(pid).fstat(call.fd),
      'fd-path': (call, { pid }) => ({ path: table(pid).pathOf(call.fd) }),
    };
  }

  /**
   * Spawns a new process (08 §3, FR-4.1). Validates `cwd` (`ENOENT` / `ENOTDIR`) and the active
   * process cap (`ERR_PROCESS_LIMIT` / `EAGAIN`) before allocating a PID.
   */
  async spawn(command: string, args: readonly string[] = [], opts: SpawnOptions = {}): Promise<SpawnedProcess> {
    if (this.disposed) throw novaError('ERR_INTERNAL', { detail: 'ProcessManager is disposed' });
    // Reserve the slot synchronously: `pool.acquire()` below awaits, and concurrent spawns must
    // not all pass the check before any of them is recorded (review fix #1).
    if (this.activeCount + this.pendingSpawns >= this.maxProcesses) throw createProcessLimitError(this.maxProcesses);
    this.pendingSpawns++;
    try {
      return await this.spawnReserved(command, args, opts);
    } finally {
      this.pendingSpawns--;
    }
  }

  private async spawnReserved(command: string, args: readonly string[], opts: SpawnOptions): Promise<SpawnedProcess> {

    const ppid = opts.ppid ?? KERNEL_PID;
    const parent = ppid !== KERNEL_PID ? this.entries.get(ppid)?.record : undefined;
    const cwd = posix.resolve(parent?.cwd ?? '/project', opts.cwd ?? parent?.cwd ?? '/project');
    const st = this.volume.stat(cwd, { follow: true });
    if (st.kind !== 'dir') throw systemError('ENOTDIR', 'spawn', cwd);

    const env = buildProcessEnv(this.baseEnv, parent?.env, opts.env);
    const resolved = resolveCommand(this.volume, command, { cwd, env, isShellCaller: opts.isShellCaller, builtinCommands: this.builtinCommands });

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

    if (resolved === null) {
      opts.ipcPort?.close();
      const record = createInertProcessRecord({ pid, ppid, pgid, command, args, cwd, env, isShell, persistent, isWorkerThread });
      const entry: ManagedEntry = {
        record, pooled: null, controlObj: null, stdio, fds,
        detached: opts.detached ?? false, detachLazy: null, escalationTimer: null, stdinQueue: new ProcessStdinQueue(),
      };
      this.entries.set(pid, entry);
      parent?.children.add(pid);
      queueMicrotask(() => {
        if (!isActiveProcess(record.status)) return;
        record.status = 'running';
        this.emit('process-start', { pid, ppid, pgid, command, args: [...args], cwd });
        stdio.pushStderr(utf8Encode(`sh: ${command}: command not found\n`));
        record.status = 'exiting';
        this.finalizeProcess(entry, 'exited', 127, null);
      });
      return stdio.handle;
    }

    const pooled = await this.pool.acquire();
    if (opts.terminal && pooled.control) pooled.control.resize(opts.terminal.cols, opts.terminal.rows);

    const record: ProcessRecord = {
      pid, ppid, pgid, command, args: [...args], cwd, env,
      status: 'spawning', exitCode: null, signal: null,
      worker: pooled.worker, startedAt: Date.now(),
      ports: new Set(), children: new Set(),
      isShell, persistent, isWorkerThread, control: pooled.controlView,
    };

    const { lazyWorkerPort, detachLazy } = openLazyFsChannel(this.lazyServer, pid);
    const entry: ManagedEntry = {
      record, pooled, controlObj: pooled.control, stdio, fds,
      detached: opts.detached ?? false, detachLazy, escalationTimer: null,
      stdinQueue: new ProcessStdinQueue(),
    };
    this.entries.set(pid, entry);
    parent?.children.add(pid);

    this.bridge?.addWorker(pid, pooled.worker);
    pooled.worker.onmessage = (e: MessageEvent) => this.onWorkerMessage(pid, e.data);
    pooled.worker.onerror = (e: ErrorEvent) => {
      e.preventDefault?.();
      this.handleWorkerCrash(entry, { code: 'ERR_WORKER_CRASHED', message: e.message || 'Uncaught worker error' }, []);
    };

    const transfer: Transferable[] = [];
    const execMsg: Extract<KernelToWorker, { type: 'exec' }> = {
      type: 'exec', pid, ppid, pgid, command: resolved, args: [...args], cwd, env, isShell, persistent, isWorkerThread,
    };
    if (opts.terminal) execMsg.terminal = opts.terminal;
    if (opts.ipcPort) {
      execMsg.ipcPort = opts.ipcPort;
      transfer.push(opts.ipcPort);
    }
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
      if (!entry || !isActiveProcess(entry.record.status)) return;

      if (hasSpoofedPid(raw, boundPid)) {
        this.log.warn(
          'protocol-violation: worker sent mismatched pid; killing worker',
          { expectedPid: boundPid, receivedPid: (raw as { pid: number }).pid, type: (raw as { type?: unknown }).type },
          boundPid,
        );
        this.kill(boundPid, 'SIGKILL');
        return;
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

      this.onWorkerFrame?.(boundPid, raw);
      if (this.httpKernel.handle(boundPid, raw)) return;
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
            pid: record.pid, ppid: record.ppid, pgid: record.pgid,
            command: record.command, args: [...record.args], cwd: record.cwd,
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
      case 'spawn-child':
        void this.spawnChild(record.pid, msg.reqId, msg.command, msg.args, msg.opts);
        break;
      case 'child-stdin': {
        const child = this.entries.get(msg.childPid);
        if (child && isActiveProcess(child.record.status)) {
          if (msg.data) sendStdin(child.record.worker, child.stdinQueue, child.controlObj, msg.data);
          if (msg.eof) sendStdinEof(child.record.worker, child.stdinQueue, child.controlObj);
        }
        break;
      }
      case 'child-kill':
        this.kill(msg.childPid, msg.signal as ProcessSignal);
        break;
      case 'log':
        this.log.log(msg.level, msg.msg, msg.data, record.pid);
        break;
      case 'crash':
        this.handleWorkerCrash(entry, msg.error, msg.recentModules);
        break;
      default:
        this.log.debug('unhandled worker message in Phase 4', { type: msg.type }, record.pid);
        break;
    }
  }

  /** Sends a signal to `pid` (08 §5, S4.3). */
  kill(pid: number, signal: ProcessSignal = 'SIGTERM', opts: KillOptions = {}): boolean {
    const entry = this.entries.get(pid);
    if (!entry || !isActiveProcess(entry.record.status)) return false;

    if (signal === 'SIGKILL') {
      this.log.info('killing process with SIGKILL', { pid }, pid);
      this.finalizeProcess(entry, 'killed', 137, 'SIGKILL');
      return true;
    }
    if (signal === 'SIGWINCH') {
      this.resize(pid, entry.controlObj?.cols ?? 80, entry.controlObj?.rows ?? 24);
      return true;
    }
    if (signal === 'SIGINT') {
      entry.controlObj?.interrupt(2);
      this.syncChannel?.wakePendingSlots();
      entry.stdinQueue.rejectAll(systemError('EINTR', 'read'));
    }

    try {
      entry.record.worker.postMessage({ type: 'signal', signal });
    } catch {
      // Worker may already be terminating.
    }

    const escalateMs =
      opts.escalateAfterMs ?? (opts.force ? (signal === 'SIGINT' ? SIGINT_ESCALATE_MS : SIGTERM_GRACE_MS) : undefined);
    if (escalateMs !== undefined && entry.escalationTimer === null) {
      entry.escalationTimer = setTimeout(() => {
        entry.escalationTimer = null;
        if (isActiveProcess(entry.record.status)) {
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
      if (record.pgid === pgid && isActiveProcess(record.status) && this.kill(record.pid, signal, opts)) count++;
    }
    return count;
  }

  /** Updates terminal dimensions in `ProcessControl` and posts `resize` (`SIGWINCH`, 08 §5). */
  resize(pid: number, cols: number, rows: number): void {
    const entry = this.entries.get(pid);
    if (!entry || !isActiveProcess(entry.record.status)) return;
    entry.controlObj?.resize(cols, rows);
    try {
      entry.record.worker.postMessage({ type: 'resize', cols, rows });
    } catch {
      // Ignore.
    }
  }

  private deliverStdin(pid: number, chunk: Uint8Array): void {
    const entry = this.entries.get(pid);
    if (entry && isActiveProcess(entry.record.status)) sendStdin(entry.record.worker, entry.stdinQueue, entry.controlObj, chunk);
  }

  private deliverStdinEof(pid: number): void {
    const entry = this.entries.get(pid);
    if (entry && isActiveProcess(entry.record.status)) sendStdinEof(entry.record.worker, entry.stdinQueue, entry.controlObj);
  }

  private handleWorkerCrash(entry: ManagedEntry, rawError: NovaErrorJSON, recentModules: string[]): void {
    if (!isActiveProcess(entry.record.status)) return;
    const report = buildCrashReport(
      entry.record.pid, entry.record.command, rawError, recentModules, this.rootLogger, this.log,
    );
    this.crashes.push(report);
    if (this.crashes.length > MAX_STORED_CRASH_REPORTS) this.crashes.shift();
    this.emit('process-crash', report);
    this.finalizeProcess(entry, 'crashed', 1, null);
  }

  /**
   * `spawn-child` (08 §6, S4.4): spawn on behalf of a guest, stream its output back as `child-*`
   * frames, and report the pid or the error through `child-spawned`.
   *
   * `stdio: 'inherit'` writes straight to the parent's streams so ordering is preserved (AC4);
   * `'ignore'` drops output; the default `'pipe'` forwards to the parent as `child-stdout`/`-stderr`.
   */
  private async spawnChild(parentPid: number, reqId: string, command: string, args: readonly string[], opts: ChildSpawnOptions): Promise<void> {
    const parent = this.entries.get(parentPid);
    if (!parent || !isActiveProcess(parent.record.status)) {
      this.postTo(parent?.record.worker, { type: 'child-spawned', reqId, error: errorToJSON(novaError('ERR_INTERNAL', { detail: `parent process ${parentPid} is not running` })) });
      return;
    }
    // `fork` (08 §6): one MessageChannel, child end on `exec`, parent end on `child-spawned`.
    let childPort: MessagePort | undefined;
    let parentPort: MessagePort | undefined;
    if (opts.ipc) {
      const channel = new MessageChannel();
      childPort = channel.port1;
      parentPort = channel.port2;
    }
    let childPid: number;
    try {
      const spawned = await this.spawn(command, args, {
        ppid: parentPid,
        ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
        ...(opts.env === undefined ? {} : { env: opts.env }),
        ...(opts.detached === undefined ? {} : { detached: opts.detached }),
        ...(opts.shell === undefined ? {} : { isShell: opts.shell }),
        ...(childPort ? { ipcPort: childPort } : {}),
      });
      childPid = spawned.pid;
      this.childParents.set(childPid, { parentPid, reqId, detached: opts.detached ?? false });
      this.postTo(
        parent.record.worker,
        parentPort ? { type: 'child-spawned', reqId, childPid, ipcPort: parentPort } : { type: 'child-spawned', reqId, childPid },
        parentPort ? [parentPort] : undefined,
      );

      const mode = opts.stdio ?? 'pipe';
      const reader = spawned.stdout.getReader();
      const errReader = spawned.stderr.getReader();
      const forward = async (
        r: ReadableStreamDefaultReader<Uint8Array>,
        onChunk: (chunk: Uint8Array) => void,
      ): Promise<void> => {
        for (;;) {
          const { done, value } = await r.read();
          if (done) return;
          onChunk(value);
        }
      };
      // `child-exit` waits until both pipes have been forwarded. Otherwise a fast child can exit
      // before its last stdout chunk is posted, and `exec`'s callback observes an empty buffer.
      let drained: Promise<void>;
      if (mode === 'pipe') {
        drained = Promise.all([
          forward(reader, (chunk) => this.postTo(parent.record.worker, { type: 'child-stdout', childPid, data: chunk })),
          forward(errReader, (chunk) => this.postTo(parent.record.worker, { type: 'child-stderr', childPid, data: chunk })),
        ]).then(() => undefined);
      } else if (mode === 'inherit') {
        drained = Promise.all([
          forward(reader, (chunk) => parent.stdio.pushStdout(chunk)),
          forward(errReader, (chunk) => parent.stdio.pushStderr(chunk)),
        ]).then(() => undefined);
      } else {
        routerCancel(reader);
        routerCancel(errReader);
        drained = Promise.resolve();
      }

      void (async () => {
        const code = await spawned.exit;
        await drained;
        this.childParents.delete(childPid);
        // A detached child still reports exit while the parent is alive; `postTo` ignores a parent
        // that has already gone.
        this.postTo(parent.record.worker, { type: 'child-exit', childPid, code: code ?? null, signal: null });
      })();
    } catch (err) {
      childPort?.close();
      parentPort?.close();
      this.postTo(parent.record.worker, { type: 'child-spawned', reqId, error: errorToJSON(err) });
    }
  }

  /** Posts to a worker, swallowing "already terminated" so exit paths stay simple. */
  private postTo(worker: WorkerLike | undefined, msg: KernelToWorker, transfer?: Transferable[]): void {
    if (!worker) return;
    try {
      worker.postMessage(msg, transfer);
    } catch {
      // The process is gone; nothing to tell it.
    }
  }

  private finalizeProcess(
    entry: ManagedEntry,
    terminalStatus: 'exited' | 'killed' | 'crashed',
    exitCode: number,
    signal: string | null,
  ): void {
    const { record } = entry;
    if (!isActiveProcess(record.status)) return;

    if (entry.escalationTimer !== null) {
      clearTimeout(entry.escalationTimer);
      entry.escalationTimer = null;
    }
    record.status = terminalStatus;
    record.exitCode = exitCode;
    record.signal = signal;

    this.httpKernel.releaseAll(record.pid);
    if (record.ports.size > 0 || this.onReleasePorts) {
      record.ports.clear();
      this.onReleasePorts?.(record.pid);
    }

    const childKillSignal: ProcessSignal =
      terminalStatus === 'exited' && (signal === 'SIGINT' || signal === 'SIGTERM' || signal === 'SIGHUP')
        ? signal
        : 'SIGKILL';
    for (const childPid of [...record.children]) {
      const childEntry = this.entries.get(childPid);
      if (childEntry && !childEntry.detached && isActiveProcess(childEntry.record.status)) {
        this.kill(childPid, childKillSignal, { force: true });
      }
    }

    entry.fds.closeAll();
    this.watchManager.releaseAll(record.pid);
    entry.detachLazy?.();
    entry.detachLazy = null;
    this.bridge?.removeWorker(record.pid);
    entry.stdinQueue.rejectAll(systemError('EINTR', 'read'));

    if (entry.pooled) {
      this.pool.discard(entry.pooled);
      entry.pooled = null;
    }

    entry.stdio.finish(exitCode);
    const dropped = entry.stdio.droppedBytes();
    if (dropped.stdout + dropped.stderr + dropped.output > 0) {
      this.log.debug('unread process output was capped', { ...dropped }, record.pid);
    }
    this.log.info('process exited', { status: terminalStatus, code: exitCode, signal }, record.pid);
    this.emit('process-exit', {
      pid: record.pid, ppid: record.ppid, command: record.command, code: exitCode, signal, status: terminalStatus,
    });
  }

  /** Kills all active processes and disposes the underlying `WorkerPool`. */
  dispose(): void {
    this.disposed = true;
    for (const { record } of this.entries.values()) {
      if (isActiveProcess(record.status)) this.kill(record.pid, 'SIGKILL');
    }
    this.pool.dispose();
  }
}

/** Reads a `ReadableStream` to completion. */
async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Cancels a reader whose output is deliberately discarded (`stdio: 'ignore'`). */
function routerCancel(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  void reader.cancel().catch(() => undefined);
}
