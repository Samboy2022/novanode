/**
 * `WorkerKernel`: bootstrap and message router running inside each Process Worker (08 §9, S4.1).
 *
 * - Validates every inbound message with {@link isKernelToWorker} (ADR 0005, P4.T1.2).
 * - `init` → `setupGlobals`, `attachVfs`, `preloadP0`, posts `{ type: 'ready', workerId, build }`.
 * - `exec` → configures `process`, attaches degraded snapshot / lazy FS port, runs target.
 * - Other messages (`stdin`, `signal`, `resize`, `vfs-sync`, `vfs-remap`, …) route via `dispatch`.
 */
import { NN_BUILD } from '../shared/build-info';
import { NODE_EXEC_PATH } from '../shared/constants';
import { utf8Decode, utf8Encode } from '../shared/encoding';
import { errorToJSON } from '../shared/errors';
import { posix } from '../shared/path';
import { isKernelToWorker } from '../shared/protocol.guards';
import type { KernelToWorker, MessageSignal, WorkerConfig, WorkerToKernel } from '../shared/protocol';
import { LazyFsClient } from './lazy-fs';
import { ProcessControl } from './process-control';
import { SharedVFSReader } from './shared-vfs-reader';
import { SnapshotView } from './snapshot-view';
import { SyncChannelClient } from './sync-channel-client';
import {
  BufferPlaceholder,
  StdioBatcher,
  WorkerExitSignal,
  WorkerProcessPlaceholder,
  setupWorkerGlobals,
} from './worker-stdio';
import { WorkerVFS } from './worker-vfs';

/** Minimal worker global scope surface (allows running `WorkerKernel` in Node unit tests). */
export interface WorkerGlobalScopeLike {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener?(type: string, listener: (e: unknown) => void): void;
  fetch?: typeof fetch;
}

/** Default exit codes for fatal signals (`128 + signum`, 08 §5, FR-4.4). */
export const SIGNAL_EXIT_CODES: Readonly<Record<MessageSignal, number | null>> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
  SIGTSTP: null,
  SIGCONT: null,
};

let nextLocalWorkerSeq = 1;

/**
 * One Process Worker's kernel bootstrap and protocol router (08 §9).
 */
export class WorkerKernel {
  readonly workerId: string;
  private readonly build: string;
  private readonly scope: WorkerGlobalScopeLike & Record<string, unknown>;
  private readonly rawPost: (msg: unknown, transfer?: Transferable[]) => void;
  private readonly rawFetch: typeof fetch | undefined;
  readonly batcher: StdioBatcher;
  readonly proc: WorkerProcessPlaceholder;

  private config: WorkerConfig | null = null;
  private syncSab: SharedArrayBuffer | undefined;
  private reader: SharedVFSReader | undefined;
  private lazyClient: LazyFsClient | undefined;
  control: ProcessControl | undefined;
  syncClient: SyncChannelClient | undefined;
  vfs: WorkerVFS | undefined;

  private pid = 0;
  private initialized = false;
  private exited = false;
  readonly recentModules: string[] = [];

  constructor(scope: WorkerGlobalScopeLike, buildOverride: string = NN_BUILD) {
    this.workerId = `w-${nextLocalWorkerSeq++}-${Math.random().toString(36).slice(2, 8)}`;
    this.build = buildOverride;
    this.scope = scope as WorkerGlobalScopeLike & Record<string, unknown>;
    this.rawPost = scope.postMessage.bind(scope);
    this.rawFetch = typeof scope.fetch === 'function' ? scope.fetch.bind(scope) : undefined;
    this.batcher = new StdioBatcher((msg, transfer) => this.post(msg, transfer));
    this.proc = new WorkerProcessPlaceholder(this.batcher, (code) => {
      this.finishProcess(code);
      throw new WorkerExitSignal(code);
    });
    this.scope.onmessage = (e: MessageEvent) => this.onMessage(e.data);
  }

  /** Posts a typed message to the kernel using the captured host `postMessage`. */
  post(msg: WorkerToKernel, transfer?: Transferable[]): void {
    if (transfer && transfer.length > 0) this.rawPost(msg, transfer);
    else this.rawPost(msg);
  }

  /** Validates and dispatches one inbound kernel message (08 §9). Never throws. */
  onMessage(raw: unknown): void {
    if (!isKernelToWorker(raw)) {
      if (this.initialized) {
        this.post({ type: 'log', pid: this.pid, level: 'warn', msg: 'protocol-violation: invalid kernel message dropped' });
      }
      return;
    }
    try {
      switch (raw.type) {
        case 'init':
          this.handleInit(raw);
          break;
        case 'exec':
          void this.runProcess(raw);
          break;
        default:
          this.dispatch(raw);
          break;
      }
    } catch (err) {
      if (err instanceof WorkerExitSignal) return;
      this.reportCrash(err);
    }
  }

  private handleInit(msg: Extract<KernelToWorker, { type: 'init' }>): void {
    this.config = msg.config;
    this.syncSab = msg.syncSab;
    setupWorkerGlobals(this.scope, msg.config, this.batcher, this.proc, this.rawFetch);
    this.attachVfsOnInit(msg);
    this.preloadP0();
    this.initialized = true;
    this.post({ type: 'ready', workerId: this.workerId, build: this.build });
  }

  private attachVfsOnInit(msg: Extract<KernelToWorker, { type: 'init' }>): void {
    if (msg.controlSab) this.control = new ProcessControl(msg.controlSab);
    if (msg.syncSab) {
      this.syncClient = new SyncChannelClient(msg.syncSab, {
        pid: 0,
        post: (m) => this.post(m),
        interrupted: () => this.control?.takeInterrupt() ?? false,
      });
    }
    if (msg.vfsSab) {
      this.reader = new SharedVFSReader(msg.vfsSab);
      this.vfs = new WorkerVFS({
        reader: this.reader,
        sync: this.syncClient,
        ackRemap: (generation) => this.post({ type: 'vfs-remap-ack', pid: this.pid, generation }),
      });
    }
  }

  /** Pre-warms core encoders/path/polyfill structures during pool warm-up (08 §2, §9). */
  private preloadP0(): void {
    void posix.normalize('/project');
    void utf8Decode(utf8Encode(''));
    void BufferPlaceholder.alloc(0);
  }

  private attachVfsOnExec(msg: Extract<KernelToWorker, { type: 'exec' }>): void {
    if (this.syncSab) {
      this.syncClient = new SyncChannelClient(this.syncSab, {
        pid: msg.pid,
        post: (m) => this.post(m),
        interrupted: () => this.control?.takeInterrupt() ?? false,
      });
    }
    if (msg.lazyFsPort) this.lazyClient = new LazyFsClient(msg.lazyFsPort);
    if (this.reader) {
      this.vfs = new WorkerVFS({
        reader: this.reader,
        sync: this.syncClient,
        lazy: this.lazyClient,
        cwd: msg.cwd,
        ackRemap: (generation) => this.post({ type: 'vfs-remap-ack', pid: this.pid, generation }),
      });
    } else if (msg.snapshot) {
      const snapView = new SnapshotView(msg.snapshot);
      this.vfs = new WorkerVFS({
        snapshot: snapView,
        lazy: this.lazyClient,
        cwd: msg.cwd,
      });
    }
  }

  private async runProcess(msg: Extract<KernelToWorker, { type: 'exec' }>): Promise<void> {
    this.pid = msg.pid;
    this.batcher.setPid(msg.pid);
    this.attachVfsOnExec(msg);
    const argv =
      msg.command.kind === 'node' && msg.command.entry === 'node'
        ? [NODE_EXEC_PATH, ...msg.args]
        : [NODE_EXEC_PATH, msg.command.entry, ...msg.args];
    this.proc.configure({
      pid: msg.pid,
      ppid: msg.ppid,
      cwd: msg.cwd,
      env: msg.env,
      argv,
      terminal: msg.terminal,
    });
    if (this.control && msg.terminal) {
      this.proc.stdout.columns = msg.terminal.cols;
      this.proc.stdout.rows = msg.terminal.rows;
    }
    this.post({ type: 'started', pid: msg.pid });

    try {
      if (msg.command.kind === 'builtin' && msg.command.entry.startsWith('__test-')) {
        await this.runTestTarget(msg.command.entry, msg.args);
        return;
      }
      // Phase 5 (ScriptEngine) and Phase 9 (ShellInterpreter / npm CLI) wire in here.
      this.batcher.write('stderr', `novanode: ${msg.command.kind} execution ('${msg.command.entry}') requires Phase 5 ScriptEngine\n`);
      this.finishProcess(1);
    } catch (err) {
      if (err instanceof WorkerExitSignal) return;
      this.reportCrash(err);
    }
  }

  private dispatch(msg: Exclude<KernelToWorker, { type: 'init' | 'exec' }>): void {
    if (this.vfs?.onKernelMessage(msg)) return;
    switch (msg.type) {
      case 'stdin':
        this.proc.stdin.pushFrame(msg.data, msg.eof);
        break;
      case 'resize':
        this.proc.stdout.columns = msg.cols;
        this.proc.stdout.rows = msg.rows;
        this.proc.stdout.emit('resize');
        this.proc.emit('SIGWINCH');
        break;
      case 'signal':
        this.handleSignal(msg.signal);
        break;
      default:
        break;
    }
  }

  private handleSignal(sig: MessageSignal): void {
    if (this.exited || this.pid <= 0) return;
    if (this.proc.listenerCount(sig) > 0) {
      this.proc.emit(sig);
      return;
    }
    const code = SIGNAL_EXIT_CODES[sig];
    if (code !== null) this.finishProcess(code, sig);
  }

  /** Flushes stdio and posts `exit` once (05 §6.2 `exiting → exited`). */
  finishProcess(code: number, signal?: string): void {
    if (this.exited || this.pid <= 0) return;
    this.exited = true;
    this.batcher.flushAll();
    this.lazyClient?.close();
    const exitMsg: Extract<WorkerToKernel, { type: 'exit' }> = { type: 'exit', pid: this.pid, code };
    if (signal !== undefined) exitMsg.signal = signal;
    this.post(exitMsg);
  }

  private reportCrash(err: unknown): void {
    if (this.exited) return;
    this.exited = true;
    this.batcher.flushAll();
    this.lazyClient?.close();
    if (this.pid > 0) {
      this.post({
        type: 'crash',
        pid: this.pid,
        error: errorToJSON(err),
        recentModules: [...this.recentModules],
      });
    }
  }

  /**
   * Minimal built-in `__test-*` targets used by Phase 4 process tests before `ScriptEngine` lands
   * in Phase 5 (`BUILD-PLAN.md` Phase 4 Note).
   */
  private async runTestTarget(entry: string, args: string[]): Promise<void> {
    switch (entry) {
      case '__test-echo': {
        let code = 0;
        let words = args;
        if (args[0]?.startsWith('--exit=')) {
          code = Number(args[0].slice('--exit='.length)) || 0;
          words = args.slice(1);
        }
        if (words.length > 0 || code === 0) this.batcher.write('stdout', `${words.join(' ')}\n`);
        this.finishProcess(code);
        return;
      }
      case '__test-env': {
        const info = {
          pid: this.proc.pid,
          ppid: this.proc.ppid,
          cwd: this.proc.cwd(),
          env: this.proc.env,
          argv: this.proc.argv,
          isTTY: this.proc.stdout.isTTY,
          cols: this.proc.stdout.columns,
          rows: this.proc.stdout.rows,
          hasImportScripts: typeof this.scope.importScripts !== 'undefined',
        };
        this.batcher.write('stdout', `${JSON.stringify(info)}\n`);
        this.finishProcess(0);
        return;
      }
      case '__test-burst': {
        const count = Number(args[0] ?? 50);
        const size = Number(args[1] ?? 16);
        const chunk = new Uint8Array(size).fill(65); // 'A'
        for (let i = 0; i < count; i++) this.batcher.write('stdout', chunk);
        if (args[2] === 'hold') {
          await new Promise((r) => setTimeout(r, Number(args[3] ?? 20)));
        }
        this.finishProcess(0);
        return;
      }
      case '__test-cat': {
        await new Promise<void>((resolve) => {
          this.proc.stdin.on('data', (chunk) => this.batcher.write('stdout', chunk as Uint8Array));
          this.proc.stdin.once('end', () => resolve());
        });
        this.finishProcess(0);
        return;
      }
      case '__test-sleep': {
        const ms = Number(args[0] ?? 10_000);
        await new Promise<void>((resolve) => setTimeout(resolve, ms));
        this.finishProcess(0);
        return;
      }
      case '__test-signal': {
        const mode = args[0] ?? 'none';
        const sig = (args[1] ?? 'SIGINT') as MessageSignal;
        this.proc.stdout.on('resize', () => {
          this.batcher.write('stdout', `resize:${this.proc.stdout.columns}x${this.proc.stdout.rows}\n`);
          this.batcher.flush('stdout');
        });
        if (mode === 'handle') {
          this.proc.on(sig, () => {
            this.batcher.write('stdout', `handled:${sig}\n`);
            this.batcher.flush('stdout');
            if (args[2] === 'exit') this.finishProcess(0);
          });
        }
        this.batcher.write('stdout', 'ready\n');
        this.batcher.flush('stdout');
        await new Promise<void>((resolve) => {
          this.proc.stdin.once('end', () => resolve());
        });
        this.finishProcess(0);
        return;
      }
      case '__test-loop': {
        this.batcher.write('stdout', 'looping\n');
        this.batcher.flush('stdout');
        for (;;) {
          // Intentional infinite busy loop for S4.3 AC3 SIGINT → 3 s SIGKILL escalation test.
          if (this.exited) break;
        }
        return;
      }
      case '__test-sync': {
        this.batcher.write('stdout', 'blocking\n');
        this.batcher.flush('stdout');
        try {
          if (!this.syncClient) throw new Error('no SyncChannelClient');
          this.syncClient.call({ kind: 'spawn-sync', command: args[0] ?? 'sleep', args: args.slice(1), opts: {} });
          this.finishProcess(0);
        } catch (e) {
          const code = (e as { code?: string }).code ?? 'UNKNOWN';
          this.batcher.write('stdout', `interrupted:${code}\n`);
          this.finishProcess(130, 'SIGINT');
        }
        return;
      }
      case '__test-crash': {
        const logCount = Number(args[1] ?? 10);
        const mod = args[2] ?? '/project/crash-target.js';
        this.recentModules.push('/project/entry.js', mod);
        for (let i = 0; i < logCount; i++) {
          this.post({ type: 'log', pid: this.pid, level: 'info', msg: `worker-log-${i}` });
        }
        if (args[0] === 'onerror') {
          setTimeout(() => {
            throw new Error(`uncaught worker crash in ${mod}`);
          }, 0);
          await new Promise(() => {}); // wait for uncaught ErrorEvent
        }
        throw new Error(`fatal crash in ${mod}`);
      }
      case '__test-spoof': {
        const fakePid = Number(args[0] ?? 9999);
        this.rawPost({ type: 'stdout', pid: fakePid, data: new Uint8Array([120]) });
        await new Promise((r) => setTimeout(r, 5_000));
        this.finishProcess(0);
        return;
      }
      default:
        this.finishProcess(127);
    }
  }
}

/** Installs a {@link WorkerKernel} on the current dedicated worker global scope. */
export function installWorkerKernel(scope: WorkerGlobalScopeLike): WorkerKernel {
  return new WorkerKernel(scope);
}
