/**
 * `WorkerKernel`: bootstrap and message router running inside each Process Worker (08 §9, S4.1).
 *
 * - Validates every inbound message with {@link isKernelToWorker} (ADR 0005, P4.T1.2).
 * - `init` → `setupGlobals`, `attachVfs`, `preloadP0`, posts `{ type: 'ready', workerId, build }`.
 * - `exec` → configures `process`, attaches degraded snapshot / lazy FS port, runs target.
 * - Other messages (`stdin`, `signal`, `resize`, `vfs-sync`, `vfs-remap`, …) route via `dispatch`.
 */
import { IdbTransformStore, TransformCache } from '../engine/transform-cache';
import { runNode } from '../engine/node-runtime';
import { BuiltinRegistry, registerCoreBuiltins } from '../engine/builtins';
import type { ScriptEngine } from '../engine/script-engine';
import { registerNodePolyfills, type PolyfillHost } from '../polyfills';
import { ChildProcessRegistry } from '../polyfills/node/child_process';
import { HttpRegistry } from '../polyfills/node/http';
import { attachProcessIpc, runSimpleShell } from './simple-shell';
import { WorkerWatcherRegistry } from '../polyfills/node/fs-watch';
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
  type FetchHook,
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

/** Fallback `Buffer` used only if the scope has none yet (the real one comes from `node:buffer`). */
const BufferShim = {
  from: (input: string | ArrayBuffer | ArrayLike<number>): Uint8Array =>
    typeof input === 'string' ? utf8Encode(input) : input instanceof ArrayBuffer ? new Uint8Array(input.slice(0)) : Uint8Array.from(input as ArrayLike<number>),
  alloc: (size: number): Uint8Array => new Uint8Array(size),
  isBuffer: (v: unknown): v is Uint8Array => v instanceof Uint8Array,
  concat: (list: readonly Uint8Array[]): Uint8Array => {
    const len = list.reduce((n, b) => n + b.byteLength, 0);
    const out = new Uint8Array(len);
    let at = 0;
    for (const b of list) {
      out.set(b, at);
      at += b.byteLength;
    }
    return out;
  },
  byteLength: (input: string | Uint8Array): number => (typeof input === 'string' ? utf8Encode(input).byteLength : input.byteLength),
};

let nextLocalWorkerSeq = 1;

// Native timers, captured before the script engine installs Node's tracked timers on the global.
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
const NATIVE_TIMERS = {
  setTimeout: (fn: () => void, ms?: number): unknown => nativeSetTimeout(fn, ms),
  clearTimeout: (id: unknown): void => nativeClearTimeout(id as ReturnType<typeof setTimeout>),
};

/** What a builtin target receives (the kernel, its arguments and the raw worker scope). */
export interface BuiltinTargetContext {
  kernel: WorkerKernel;
  args: string[];
  scope: WorkerGlobalScopeLike & Record<string, unknown>;
}

/**
 * An in-worker builtin command (`ExecTarget.kind === 'builtin'`). Production registers none yet
 * (shell builtins arrive in Phase 9); tests inject their `__test-*` targets here, so test code never
 * ships in `__worker__.js`.
 */
export type BuiltinTarget = (ctx: BuiltinTargetContext) => Promise<void>;

/** Options for {@link WorkerKernel}. */
export interface WorkerKernelOptions {
  /** Build hash reported in `ready` (default: this bundle's `NN_BUILD`). */
  build?: string;
  /** Builtin commands this worker can run. */
  targets?: Readonly<Record<string, BuiltinTarget>>;
}

/**
 * One Process Worker's kernel bootstrap and protocol router (08 §9).
 */
export class WorkerKernel {
  readonly workerId: string;
  private readonly build: string;
  private readonly scope: WorkerGlobalScopeLike & Record<string, unknown>;
  private readonly rawPost: (msg: unknown, transfer?: Transferable[]) => void;
  /** True once this process posted `exit` or `crash`. */
  get hasExited(): boolean {
    return this.exited;
  }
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

  private readonly targets: Readonly<Record<string, BuiltinTarget>>;
  private readonly fetchHook: FetchHook = {};
  /** Script engine of the running `node` process (Phase 5). */
  engine: ScriptEngine | undefined;
  /** Phase 6 builtin registry, built once per worker and reused across processes. */
  private builtins: BuiltinRegistry | undefined;
  /** Boot problems recorded before the kernel can post them (diagnostics, 08 §9). */
  private readonly earlyBootWarnings: string[] = [];
  /**
   * This process's `fs.watch` registry. It lives on the kernel, not in the polyfills, so
   * `dispatch` can route `fs-events` frames to the right `FSWatcher` (S6.2 AC5).
   */
  readonly watchers = new WorkerWatcherRegistry(() => this.syncClient);
  /** This process's children, so `child-*` frames reach their `ChildProcess` (S4.4). */
  readonly children = new ChildProcessRegistry();
  /** This process's HTTP servers (S7.1). Cleared on each `exec` because the worker is pooled. */
  readonly http = new HttpRegistry();

  constructor(scope: WorkerGlobalScopeLike, opts: WorkerKernelOptions = {}) {
    this.workerId = `w-${nextLocalWorkerSeq++}-${Math.random().toString(36).slice(2, 8)}`;
    this.build = opts.build ?? NN_BUILD;
    this.targets = opts.targets ?? {};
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
    setupWorkerGlobals(this.scope, msg.config, this.batcher, this.proc, this.rawFetch, this.fetchHook);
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
    // Phase 6 P0 polyfills are global state (`process.nextTick`, `console`, `Buffer`), so they must
    // exist before the first guest line runs — and per 08 §2 the cost belongs here, in pool warm-up,
    // not in the spawn path. A failure here must never stop `ready` from being posted (the worker
    // would hang forever and the spawn would time out), so it is logged and the boot continues with
    // whatever did install.
    try {
      this.polyfills();
    } catch (err) {
      this.earlyBootWarnings.push(`polyfill warm-up failed: ${String(err)}`);
    }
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
    // Boot diagnostics collected before a pid existed can only be posted now (08 §9 `log` carries a pid).
    while (this.earlyBootWarnings.length > 0) {
      this.post({ type: 'log', pid: msg.pid, level: 'warn', msg: this.earlyBootWarnings.shift()! });
    }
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
    if (msg.ipcPort) attachProcessIpc(this.proc, msg.ipcPort);
    this.http.clear();
    this.post({ type: 'started', pid: msg.pid });

    try {
      const target = msg.command.kind === 'builtin' && Object.hasOwn(this.targets, msg.command.entry) ? this.targets[msg.command.entry] : undefined;
      if (target) {
        await target({ kernel: this, args: msg.args, scope: this.scope });
        return;
      }
      const { kind, entry } = msg.command;
      if (kind === 'node' || (kind === 'bin' && entry !== 'npm' && entry !== 'npx')) {
        await this.runNodeTarget(entry === 'node' ? msg.args : [entry, ...msg.args], msg.persistent);
        return;
      }
      // `sh -c <simple command>` is what `exec` / `execSync` spawn (08 §6). The full shell is Phase 9.
      if (kind === 'shell') {
        await runSimpleShell(msg.args, msg.persistent, {
          writeStderr: (text) => this.batcher.write('stderr', text),
          finish: (code) => this.finishProcess(code),
          runNode: (nodeArgs, persistent) => this.runNodeTarget(nodeArgs, persistent),
        });
        return;
      }
      this.batcher.write('stderr', `novanode: ${kind} execution ('${entry}') is not available yet\n`);
      this.finishProcess(1);
    } catch (err) {
      if (err instanceof WorkerExitSignal) return;
      this.reportCrash(err);
    }
  }

  /** Runs `node <args>` through the script engine (09, P5.T7). */
  private async runNodeTarget(args: string[], persistent: boolean): Promise<void> {
    const vfs = this.vfs;
    if (!vfs) {
      this.batcher.write('stderr', 'novanode: no filesystem attached to this process\n');
      this.finishProcess(1);
      return;
    }
    await runNode(
      {
        scope: this.scope,
        proc: this.proc,
        fs: vfs,
        builtins: this.polyfills(),
        stdout: (t) => this.batcher.write('stdout', t),
        stderr: (t) => this.batcher.write('stderr', t),
        finish: (code) => this.finishProcess(code),
        isExitSignal: (err) => err instanceof WorkerExitSignal,
        nativeTimers: NATIVE_TIMERS,
        fetchHook: this.fetchHook,
        persistent,
        cache: new TransformCache(typeof indexedDB === 'undefined' ? {} : { store: new IdbTransformStore() }),
        onEngine: (engine) => {
          this.engine = engine;
        },
      },
      args,
    );
  }

  /**
   * The builtin registry for this worker (Phase 6): the Phase 5 core builtins plus every Node
   * polyfill that has landed. Built once and cached so `require` identity is stable across the
   * processes this single-use worker runs (08 §2 warm pool).
   */
  private polyfills(): BuiltinRegistry {
    if (this.builtins) return this.builtins;
    const registry = registerCoreBuiltins(new BuiltinRegistry(), {
      process: this.proc,
      cwd: () => this.proc.cwd(),
      global: this.scope,
      buffer: (this.scope.Buffer ?? BufferShim) as never,
    });
    const host = {
      process: this.proc as unknown as PolyfillHost['process'],
      cwd: () => this.proc.cwd(),
      scope: this.scope,
      registry,
      post: (msg: unknown, transfer?: Transferable[]) => this.post(msg as never, transfer),
      watcherRegistry: this.watchers,
      childRegistry: this.children,
      httpRegistry: this.http,
    } as PolyfillHost;
    // `fs` needs the filesystem view and, for writes, the blocking channel. Both are attached per
    // `exec` (a pooled worker is reused for the next process), so they are resolved on every access
    // through getters instead of being captured here.
    Object.defineProperty(host, 'vfs', { get: () => this.vfs, enumerable: true, configurable: true });
    Object.defineProperty(host, 'sync', { get: () => this.syncClient, enumerable: true, configurable: true });
    if (this.config?.memoryBudgetMb !== undefined) host.memoryBudgetMb = this.config.memoryBudgetMb;
    this.builtins = registerNodePolyfills(registry, host);
    return this.builtins;
  }

  private dispatch(msg: Exclude<KernelToWorker, { type: 'init' | 'exec' }>): void {    if (msg.type === 'vfs-sync') this.engine?.resolver.invalidate(msg.paths);
    else if (msg.type === 'vfs-invalidate') this.engine?.resolver.invalidate(msg.prefix);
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
      case 'child-spawned':
        this.children.spawned(msg.reqId, msg.childPid, msg.ipcPort);
        break;
      case 'child-stdout':
        this.children.output(msg.childPid, 'stdout', msg.data);
        break;
      case 'child-stderr':
        this.children.output(msg.childPid, 'stderr', msg.data);
        break;
      case 'child-exit':
        this.children.exit(msg.childPid, msg.code, msg.signal);
        break;
      case 'fs-events':
        // `fs.watch` change batch for one of this process's watchers (S6.2 AC5).
        this.watchers.dispatch({ watchId: msg.watchId, events: msg.events });
        break;
      case 'server-listening':
        this.http.listening(msg.reqId, msg.port, msg.error);
        break;
      case 'http-request':
        this.http.request(msg);
        break;
      case 'loopback-head':
        this.http.head(msg.reqId, msg.status, msg.statusText, msg.headers);
        break;
      case 'loopback-chunk':
        this.http.chunk(msg.reqId, msg.data);
        break;
      case 'loopback-end':
        this.http.end(msg.reqId, msg.error);
        break;
      case 'ws-open':
        this.http.open(msg, this.pid, (frame) => this.post(frame as WorkerToKernel));
        break;
      case 'ws-message':
        this.http.message(msg.connId, msg.data);
        break;
      case 'ws-close':
        this.http.closeSocket(msg.connId, msg.code, msg.reason);
        break;
      default:
        break;
    }
  }

  private handleSignal(sig: MessageSignal): void {
    if (this.exited || this.pid <= 0) return;
    // The kernel raised the interrupt flag together with this message. If no blocking call
    // consumed it, clear it now so a handled SIGINT cannot abort the next sync call (review fix #4).
    if (sig === 'SIGINT') this.control?.takeInterrupt();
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
    this.watchers.closeAll();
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
        recentModules: [...(this.engine?.recentModules ?? this.recentModules)],
      });
    }
  }
}

/** Installs a {@link WorkerKernel} on the current dedicated worker global scope. */
export function installWorkerKernel(scope: WorkerGlobalScopeLike, opts: WorkerKernelOptions = {}): WorkerKernel {
  return new WorkerKernel(scope, opts);
}
