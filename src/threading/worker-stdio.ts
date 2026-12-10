/**
 * Worker-side stdio batching and `setupGlobals` skeleton (08 §4, §9, 10 §8; S4.1, S4.2 AC5).
 *
 * - {@link StdioBatcher}: batches `stdout` / `stderr` frames per 4 ms or 32 KiB, transferring
 *   privately-owned `Uint8Array` buffers across `postMessage`.
 * - {@link WorkerProcessPlaceholder}: minimal `process` object for Phase 4–5 (replaced by the full
 *   `node:process` polyfill in Phase 6 S6.1).
 * - {@link setupWorkerGlobals}: hides `importScripts`, routes `console` to stdio frames, and
 *   installs placeholders for `process`, `Buffer`, `setImmediate`, and egress-checked `fetch`.
 */
import {
  NODE_ARCH,
  NODE_EXEC_PATH,
  NODE_PLATFORM,
  NODE_VERSION,
  NODE_VERSIONS,
  STDIO_BATCH_BYTES,
  STDIO_FLUSH_MS,
} from '../shared/constants';
import { utf8Decode, utf8Encode } from '../shared/encoding';
import { novaError } from '../shared/errors';
import type { WorkerConfig, WorkerToKernel } from '../shared/protocol';

// Captured before guest globals exist: the guest `setTimeout` is tracked by `EventLoopTracker`,
// and stdio flush timers must not keep the process alive or be cleared on exit.
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);

/** Internal control-flow signal thrown by `process.exit(code)` (08 §10). */
export class WorkerExitSignal {
  constructor(readonly code: number) {}
}

/** Posts a `WorkerToKernel` message, optionally transferring owned `ArrayBuffer`s. */
export type WorkerPostFn = (msg: WorkerToKernel, transfer?: Transferable[]) => void;

type StreamKind = 'stdout' | 'stderr';

interface StreamBuffer {
  chunks: Uint8Array[];
  bytes: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Batches worker `stdout` and `stderr` writes per 4 ms or 32 KiB (08 §4, S4.2 AC5).
 */
export class StdioBatcher {
  private pid = 0;
  private readonly post: WorkerPostFn;
  private readonly streams: Record<StreamKind, StreamBuffer> = {
    stdout: { chunks: [], bytes: 0, timer: null },
    stderr: { chunks: [], bytes: 0, timer: null },
  };

  constructor(post: WorkerPostFn) {
    this.post = post;
  }

  /** Sets the active process PID before `exec` begins. */
  setPid(pid: number): void {
    this.pid = pid;
  }

  /**
   * Queues bytes on `kind`, flushing immediately if accumulated size reaches 32 KiB.
   * - Byte input is **copied**: the caller may reuse or change its buffer after `write` returns,
   *   as with Node's synchronous TTY writes (review fix #5).
   * - Writing to one stream first flushes pending bytes of the other, so the kernel receives
   *   stdout/stderr frames in the order they were written (`console.log` then `console.error`).
   */
  write(kind: StreamKind, input: Uint8Array | string): void {
    if (this.pid <= 0) return;
    const data = typeof input === 'string' ? utf8Encode(input) : input.slice();
    if (data.byteLength === 0) return;
    const other: StreamKind = kind === 'stdout' ? 'stderr' : 'stdout';
    if (this.streams[other].bytes > 0) this.flush(other);
    const s = this.streams[kind];
    s.chunks.push(data);
    s.bytes += data.byteLength;
    if (s.bytes >= STDIO_BATCH_BYTES) {
      this.flush(kind);
    } else if (s.timer === null) {
      s.timer = nativeSetTimeout(() => this.flush(kind), STDIO_FLUSH_MS);
    }
  }

  /** Flushes one stream immediately with a transferred `ArrayBuffer`. */
  flush(kind: StreamKind): void {
    const s = this.streams[kind];
    if (s.timer !== null) {
      nativeClearTimeout(s.timer);
      s.timer = null;
    }
    if (s.bytes === 0 || this.pid <= 0) {
      s.chunks.length = 0;
      s.bytes = 0;
      return;
    }
    const out = new Uint8Array(s.bytes);
    let offset = 0;
    for (const c of s.chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    s.chunks.length = 0;
    s.bytes = 0;
    this.post({ type: kind, pid: this.pid, data: out }, [out.buffer]);
  }

  /** Synchronously flushes both `stdout` and `stderr` (called before `exit`). */
  flushAll(): void {
    this.flush('stdout');
    this.flush('stderr');
  }
}

type Listener = (...args: unknown[]) => void;

class TinyEmitter {
  private readonly map = new Map<string, Listener[]>();

  on(event: string, fn: Listener): this {
    let list = this.map.get(event);
    if (!list) this.map.set(event, (list = []));
    list.push(fn);
    return this;
  }

  once(event: string, fn: Listener): this {
    const wrap: Listener = (...args) => {
      this.off(event, wrap);
      fn(...args);
    };
    return this.on(event, wrap);
  }

  off(event: string, fn: Listener): this {
    const list = this.map.get(event);
    if (!list) return this;
    const idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) this.map.delete(event);
    return this;
  }

  removeListener(event: string, fn: Listener): this {
    return this.off(event, fn);
  }

  removeAllListeners(event?: string): this {
    if (event === undefined) this.map.clear();
    else this.map.delete(event);
    return this;
  }

  listeners(event: string): Listener[] {
    return [...(this.map.get(event) ?? [])];
  }

  listenerCount(event: string): number {
    return this.map.get(event)?.length ?? 0;
  }

  emit(event: string, ...args: unknown[]): boolean {
    const list = this.map.get(event);
    if (!list || list.length === 0) return false;
    for (const fn of [...list]) fn(...args);
    return true;
  }
}

/** Minimal `process.stdout` / `process.stderr` stream surface before Phase 6 S6.1. */
export class WorkerWritableStdio extends TinyEmitter {
  isTTY = false;
  columns = 80;
  rows = 24;

  constructor(
    private readonly batcher: StdioBatcher,
    private readonly kind: StreamKind,
  ) {
    super();
  }

  write(chunk: Uint8Array | string): boolean {
    this.batcher.write(this.kind, chunk);
    return true;
  }
}

/**
 * Minimal `process.stdin` stream surface before Phase 6 S6.1. Input that arrives before a `data`
 * listener exists is buffered and delivered (then `end`) once one is attached, like Node.
 */
export class WorkerReadableStdin extends TinyEmitter {
  isTTY = false;
  /** EOF received from the kernel. */
  ended = false;
  private readonly pending: Uint8Array[] = [];
  private endPending = false;

  /** Pushes an inbound kernel `stdin` frame to listeners (or buffers it). */
  pushFrame(data?: Uint8Array, eof?: boolean): void {
    const flowing = this.listenerCount('data') > 0;
    if (data && data.byteLength > 0) {
      if (flowing) this.emit('data', data);
      else this.pending.push(data);
    }
    if (eof && !this.ended) {
      this.ended = true;
      if (flowing || this.pending.length === 0) this.emit('end');
      else this.endPending = true;
    }
  }

  override on(event: string, fn: Listener): this {
    super.on(event, fn);
    if (event === 'data' && (this.pending.length > 0 || this.endPending)) {
      nativeSetTimeout(() => {
        while (this.pending.length > 0 && this.listenerCount('data') > 0) this.emit('data', this.pending.shift()!);
        if (this.endPending && this.pending.length === 0) {
          this.endPending = false;
          this.emit('end');
        }
      }, 0);
    }
    return this;
  }
}

/**
 * Minimal `process` placeholder installed during S4.1 `setupGlobals` (finished in Phase 6 S6.1).
 */
export class WorkerProcessPlaceholder extends TinyEmitter {
  pid = 0;
  ppid = 1;
  argv: string[] = [NODE_EXEC_PATH];
  readonly argv0 = 'node';
  readonly execPath = NODE_EXEC_PATH;
  readonly version = NODE_VERSION;
  readonly versions = { ...NODE_VERSIONS, novanode: '0.1.0' };
  readonly platform = NODE_PLATFORM;
  readonly arch = NODE_ARCH;
  env: Record<string, string> = { NOVANODE: '1' };
  exitCode: number | undefined;
  readonly stdout: WorkerWritableStdio;
  readonly stderr: WorkerWritableStdio;
  readonly stdin: WorkerReadableStdin;
  private currentCwd = '/project';
  private readonly onExitCallback: (code: number) => never;

  constructor(batcher: StdioBatcher, onExit: (code: number) => never) {
    super();
    this.stdout = new WorkerWritableStdio(batcher, 'stdout');
    this.stderr = new WorkerWritableStdio(batcher, 'stderr');
    this.stdin = new WorkerReadableStdin();
    this.onExitCallback = onExit;
  }

  cwd(): string {
    return this.currentCwd;
  }

  /** @internal Sets process state on `exec`. */
  configure(init: {
    pid: number;
    ppid: number;
    cwd: string;
    env: Record<string, string>;
    argv: string[];
    terminal?: { cols: number; rows: number };
  }): void {
    this.pid = init.pid;
    this.ppid = init.ppid;
    this.currentCwd = init.cwd;
    // Mutate the existing object instead of replacing it: the `node:process` polyfill installs an
    // `env` Proxy that coerces writes to strings (10 §3), and the spawn env must flow through that
    // Proxy rather than silently discarding it.
    for (const key of Object.keys(this.env)) delete this.env[key];
    Object.assign(this.env, init.env);
    this.argv = init.argv;
    const isTty = init.terminal !== undefined;
    this.stdout.isTTY = isTty;
    this.stderr.isTTY = isTty;
    this.stdin.isTTY = isTty;
    if (init.terminal) {
      this.stdout.columns = init.terminal.cols;
      this.stdout.rows = init.terminal.rows;
    }
  }

  /** Terminates the guest process synchronously with `code` (08 §10). */
  exit(code?: number): never {
    const finalCode = code ?? this.exitCode ?? 0;
    this.emit('exit', finalCode);
    return this.onExitCallback(finalCode);
  }
}

function formatArg(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return v.stack ?? `${v.name}: ${v.message}`;
  if (v instanceof Uint8Array) return `<Uint8Array(${v.byteLength})>`;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** Minimal `Buffer` placeholder until Phase 6 S6.1 installs the full polyfill. */
export const BufferPlaceholder = {
  from(input: string | ArrayBuffer | ArrayLike<number>): Uint8Array {
    if (typeof input === 'string') return utf8Encode(input);
    if (input instanceof ArrayBuffer) return new Uint8Array(input.slice(0));
    return Uint8Array.from(input);
  },
  alloc(size: number, fill = 0): Uint8Array {
    const b = new Uint8Array(size);
    if (fill !== 0) b.fill(fill);
    return b;
  },
  isBuffer(v: unknown): v is Uint8Array {
    return v instanceof Uint8Array;
  },
  concat(list: readonly Uint8Array[], totalLength?: number): Uint8Array {
    const len = totalLength ?? list.reduce((n, b) => n + b.byteLength, 0);
    const out = new Uint8Array(len);
    let at = 0;
    for (const b of list) {
      const slice = at + b.byteLength > len ? b.subarray(0, Math.max(0, len - at)) : b;
      out.set(slice, at);
      at += slice.byteLength;
      if (at >= len) break;
    }
    return out;
  },
  byteLength(input: string | Uint8Array): number {
    return typeof input === 'string' ? utf8Encode(input).byteLength : input.byteLength;
  },
  toString(buf: Uint8Array): string {
    return utf8Decode(buf);
  },
};

/** Lets the script engine keep the event loop alive while a guest `fetch` is pending (09 §6). */
export interface FetchHook {
  track?: (pending: Promise<Response>) => Promise<Response>;
}

/**
 * Installs Phase 4 worker globals (`console`, hidden `importScripts`, `process`, `Buffer`,
 * `setImmediate`, and egress-checked `fetch`, 08 §9, P4.T1.3).
 */
export function setupWorkerGlobals(
  scope: Record<string, unknown>,
  config: WorkerConfig,
  batcher: StdioBatcher,
  proc: WorkerProcessPlaceholder,
  rawFetch: typeof fetch | undefined,
  fetchHook: FetchHook = {},
): void {
  // Hide `importScripts` from guest code (08 §9, 10 §8).
  try {
    Object.defineProperty(scope, 'importScripts', {
      value: undefined,
      writable: true,
      configurable: true,
    });
  } catch {
    scope.importScripts = undefined;
  }

  const writeLine = (kind: StreamKind, args: unknown[]) => {
    batcher.write(kind, `${args.map(formatArg).join(' ')}\n`);
  };
  scope.console = {
    log: (...args: unknown[]) => writeLine('stdout', args),
    info: (...args: unknown[]) => writeLine('stdout', args),
    debug: (...args: unknown[]) => writeLine('stdout', args),
    dir: (v: unknown) => writeLine('stdout', [v]),
    warn: (...args: unknown[]) => writeLine('stderr', args),
    error: (...args: unknown[]) => writeLine('stderr', args),
    trace: (...args: unknown[]) => writeLine('stderr', args),
    assert: (cond: unknown, ...args: unknown[]) => {
      if (!cond) writeLine('stderr', ['Assertion failed:', ...args]);
    },
  };

  scope.process = proc;
  scope.Buffer = BufferPlaceholder;
  scope.global = scope;

  if (typeof scope.setImmediate !== 'function') {
    scope.setImmediate = (fn: (...a: unknown[]) => void, ...args: unknown[]) => setTimeout(() => fn(...args), 0);
    scope.clearImmediate = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);
  }

  if (rawFetch) {
    const allow = new Set(config.egressAllowList ?? []);
    const blockedOrigin = config.hostOrigin;
    const egressFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      let parsed: URL | null = null;
      try {
        parsed = new URL(urlStr, blockedOrigin || 'https://localhost');
      } catch {
        parsed = null;
      }
      if (parsed && blockedOrigin && parsed.origin === blockedOrigin && !allow.has(parsed.href) && !allow.has(parsed.origin)) {
        throw novaError('ERR_EGRESS_BLOCKED', { url: parsed.href });
      }
      const pending = rawFetch(input, { ...init, credentials: 'omit' });
      return fetchHook.track ? fetchHook.track(pending) : pending;
    };
    try {
      Object.defineProperty(scope, 'fetch', { value: egressFetch, writable: false, configurable: false });
    } catch {
      scope.fetch = egressFetch;
    }
  }
}
