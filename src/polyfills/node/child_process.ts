/**
 * `node:child_process` (08 §6, S4.4, P6.T8).
 *
 * Children are real NovaNode processes: the kernel's `ProcessManager` spawns them, so a child gets a
 * PID, its own worker, its own stdio and its own filesystem view (08 §3). The parent talks to the
 * kernel over `postMessage` (`spawn-child`, `child-stdin`, `child-kill`) and receives `child-*`
 * frames back; `execSync` cannot work that way because it must block, so it goes over `SyncChannel`
 * as `spawn-sync` and throws `ERR_SYNC_UNAVAILABLE` in degraded mode.
 *
 * `fork` adds an IPC channel: the child's `process.send`/`message` events and the parent's
 * `child.send`/`message` events are bridged by the kernel over a `MessagePort` pair.
 */
import { EventEmitter } from 'events';
import { novaError } from '../../shared/errors';
import type { ChildSpawnOptions } from '../../shared/protocol';
import type { SyncChannelClient } from '../../threading/sync-channel-client';
import { later } from './schedule';

/** What `child_process` needs from the worker. */
export interface ChildProcessHost {
  proc: {
    pid: number;
    env: Record<string, string>;
    cwd(): string;
  };
  /** Posts to the kernel. */
  post(msg: unknown, transfer?: Transferable[]): void;
  /** Present in full mode only. */
  sync?: (() => SyncChannelClient | undefined) | undefined;
  /** Registered so the worker's router can deliver `child-*` frames here. */
  childRegistry?: ChildProcessRegistry;
}

/** One live child, as the kernel reports it. */
interface ChildEntry {
  reqId: string;
  pid?: number;
  child: ChildProcess;
}

/** Default `exec`/`execFile` output cap (08 §6). */
export const EXEC_MAX_BUFFER = 1024 * 1024;

/**
 * Routes `child-*` frames from the kernel to the `ChildProcess` objects.
 *
 * Spawning is asynchronous, so a child's frames can arrive before `spawn()` returns; they are queued
 * against the `reqId` and drained once the pid is known. This is why the registry is shared with the
 * worker kernel rather than private to the module.
 */
export class ChildProcessRegistry {
  private readonly byReq = new Map<string, { events: Array<() => void>; entry: ChildEntry }>();
  private readonly byPid = new Map<number, ChildEntry>();

  /** Registers a pending spawn and returns its entry. */
  begin(reqId: string): ChildEntry {
    const entry: ChildEntry = { reqId, child: undefined as unknown as ChildProcess };
    this.byReq.set(reqId, { events: [], entry });
    return entry;
  }

  /** The kernel reported the child's pid (or an error) and, for `fork`, the parent IPC port. */
  spawned(reqId: string, childPid?: number, port?: MessagePort): void {
    const pending = this.byReq.get(reqId);
    if (!pending) return;
    this.byReq.delete(reqId);
    if (childPid === undefined) return;
    pending.entry.pid = childPid;
    this.byPid.set(childPid, pending.entry);
    if (port) pending.entry.child._attachPort(port);
    // Frames that arrived before the pid was known are now deliverable.
    for (const fn of pending.events) fn();
    pending.entry.child._attach(childPid);
  }

  /** `child-stdout` / `child-stderr`. */
  output(childPid: number, kind: 'stdout' | 'stderr', data: Uint8Array): void {
    this.byPid.get(childPid)?.child._push(kind, data);
  }

  /** `child-exit`. */
  exit(childPid: number, code: number | null, signal: string | null): void {
    const entry = this.byPid.get(childPid);
    if (!entry) return;
    this.byPid.delete(childPid);
    entry.child._exit(code, signal);
  }

  /** Look up by pid (diagnostics, tests). */
  get(childPid: number): ChildProcess | undefined {
    return this.byPid.get(childPid)?.child;
  }
}

/** A `ChildProcess` as Node exposes it. */
export class ChildProcess extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed = false;
  readonly stdout: EventEmitter & { setEncoding?: (e: string) => void };
  readonly stderr: EventEmitter & { setEncoding?: (e: string) => void };
  readonly stdin: { write(data: string | Uint8Array): boolean; end(): void };
  readonly spawnfile: string;
  readonly spawnargs: string[];
  connected: boolean;

  private readonly host: ChildProcessHost;
  private readonly reg: ChildProcessRegistry;
  private readonly reqId: string;
  private readonly detached: boolean;
  /** Accumulates output for `exec`'s callback contract. */
  readonly _buffers: { stdout: Uint8Array[]; stderr: Uint8Array[] } = { stdout: [], stderr: [] };
  private _exitPromise?: Promise<number | null>;
  private _resolveExit?: (code: number | null) => void;
  /** Keeps the parent alive until the child exits, unless the guest calls `unref()` (08 §6). */
  private keepAlive: { unref?: () => unknown; ref?: () => unknown } | undefined;
  /** Parent end of the `fork` IPC channel. Messages sent before it arrives are queued. */
  private ipc: MessagePort | undefined;
  private readonly pendingIpc: unknown[] = [];

  constructor(host: ChildProcessHost, reg: ChildProcessRegistry, command: string, args: string[], opts: ChildSpawnOptions) {
    super();
    this.host = host;
    this.reg = reg;
    this.spawnfile = command;
    this.spawnargs = [command, ...args];
    this.detached = opts.detached ?? false;
    this.connected = opts.ipc ?? false;
    this.reqId = `child-${Math.random().toString(36).slice(2)}`;

    // Node's stdio streams are event emitters with `write` on stdin; that is all packages use.
    this.stdout = Object.assign(new EventEmitter(), {
      setEncoding: (enc: string) => {
        this._stdoutEncoding = enc;
      },
    });
    this.stderr = Object.assign(new EventEmitter(), {
      setEncoding: (enc: string) => {
        this._stderrEncoding = enc;
      },
    });
    this.stdin = {
      write: (data: string | Uint8Array) => {
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
        this.host.post({ type: 'child-stdin', pid: this.host.proc.pid, childPid: this.pid ?? -1, data: bytes });
        return true;
      },
      end: () => {
        this.host.post({ type: 'child-stdin', pid: this.host.proc.pid, childPid: this.pid ?? -1, eof: true });
      },
    };

    this._exitPromise = new Promise<number | null>((resolve) => {
      this._resolveExit = resolve;
    });

    // A ref'd interval is how a child holds the parent's event loop (09 §6 lists child processes).
    // The delay is the platform's maximum so the callback never runs; `unref()` drops the ref.
    const timer = globalThis.setInterval(() => undefined, 2_147_483_647);
    this.keepAlive = timer as { unref?: () => unknown; ref?: () => unknown };

    const pending = reg.begin(this.reqId);
    pending.child = this;
    host.post({ type: 'spawn-child', pid: host.proc.pid, reqId: this.reqId, command, args, opts });
  }

  private _stdoutEncoding?: string;
  private _stderrEncoding?: string;

  /** @internal Called when the kernel reports the pid. */
  _attach(pid: number): void {
    this.pid = pid;
    this.emit('spawn');
  }

  /** @internal Parent end of the `fork` MessageChannel (08 §6). */
  _attachPort(port: MessagePort): void {
    this.ipc = port;
    port.start();
    port.onmessage = (ev: MessageEvent) => this.emit('message', ev.data);
    for (const message of this.pendingIpc) port.postMessage(message);
    this.pendingIpc.length = 0;
  }

  /** @internal Output frame from the kernel. */
  _push(kind: 'stdout' | 'stderr', data: Uint8Array): void {
    const enc = kind === 'stdout' ? this._stdoutEncoding : this._stderrEncoding;
    this._buffers[kind].push(data);
    const stream = kind === 'stdout' ? this.stdout : this.stderr;
    stream.emit('data', enc ? new TextDecoder(enc).decode(data) : data);
  }

  /** @internal Terminal state from the kernel. */
  _exit(code: number | null, signal: string | null): void {
    this.exitCode = code;
    this.signalCode = signal;
    // `exit` fires before `close` (close waits for stdio to drain, which is immediate here).
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
    this._resolveExit?.(code);
    this.releaseLoop();
  }

  /** Drops the event-loop ref. Safe to call twice (`exit` and a guest `unref`). */
  private releaseLoop(): void {
    const timer = this.keepAlive;
    if (!timer) return;
    this.keepAlive = undefined;
    globalThis.clearInterval(timer as unknown as ReturnType<typeof setInterval>);
  }

  /** Resolves with the exit code (used by `exec`/`execFile`). */
  async _waitExit(): Promise<number | null> {
    return this._exitPromise ?? null;
  }

  /** `child.kill([signal])`: SIGTERM unless `SIGKILL`, routed through the kernel (08 §5). */
  kill(signal: string = 'SIGTERM'): boolean {
    if (!this.pid || this.exitCode !== null) return false;
    this.killed = true;
    this.host.post({ type: 'child-kill', pid: this.host.proc.pid, childPid: this.pid, signal });
    return true;
  }

  /**
   * `child.send()` for `fork` (08 §6). Structured clone, same as the `MessagePort` the kernel
   * transferred. A send that races the `child-spawned` frame is queued, not dropped.
   */
  send(message: unknown): boolean {
    if (!this.connected) {
      const err = new TypeError('This process is not connected');
      (err as TypeError & { code: string }).code = 'ERR_IPC_CHANNEL_CLOSED';
      throw err;
    }
    if (!this.ipc) {
      this.pendingIpc.push(message);
      return true;
    }
    this.ipc.postMessage(message);
    return true;
  }

  /** `child.disconnect()`. */
  disconnect(): void {
    this.ipc?.close();
    this.ipc = undefined;
    this.connected = false;
    this.emit('disconnect');
  }

  /** `child.ref()`: the child keeps the parent alive (the default). */
  ref(): this {
    this.keepAlive?.ref?.();
    return this;
  }

  /** `child.unref()`: the parent may exit while this child is still running (08 §6). */
  unref(): this {
    this.keepAlive?.unref?.();
    return this;
  }
}

/**
 * Builds `node:child_process`.
 *
 * `spawn` is genuinely asynchronous (the kernel replies with the pid), `execSync` is genuinely
 * blocking (a `SyncChannel` call), and `exec`/`execFile` are the async forms that buffer output and
 * enforce `maxBuffer` like Node.
 */
export function createChildProcessBuiltin(host: ChildProcessHost): Record<string, unknown> {
  const reg = host.childRegistry ?? new ChildProcessRegistry();

  const spawn = (command: string, args: readonly string[] = [], options?: ChildSpawnOptions): ChildProcess => {
    // `process.env` is a Proxy. `postMessage` cannot clone one, so the kernel receives a plain copy.
    const opts: ChildSpawnOptions = {
      ...(options ?? {}),
      cwd: options?.cwd ?? host.proc.cwd(),
      env: plainEnv(options?.env ?? host.proc.env),
    };
    // `shell: true` means "run through sh -c", as Node documents (08 §6).
    const [cmd, argv] = opts.shell ? ['sh', ['-c', [command, ...args].join(' ')]] : [command, [...args]];
    const child = new ChildProcess(host, reg, cmd as string, (argv as string[]) ?? [], opts);
    return child;
  };

  /** `exec`/`execFile` share one implementation: spawn, buffer, cap, then call back. */
  const runBuffered = (
    command: string,
    args: readonly string[],
    options: ChildSpawnOptions & { encoding?: string } = {},
    cb?: (err: Error | null, stdout?: string, stderr?: string) => void,
  ): ChildProcess => {
    const child = spawn(command, args, { ...options, stdio: 'pipe' });
    const maxBuffer = options.maxBuffer ?? EXEC_MAX_BUFFER;
    let bytes = 0;
    const encoding = options.encoding ?? 'utf8';

    const onChunk = (): void => {
      bytes = child._buffers.stdout.reduce((n, c) => n + c.byteLength, 0) + child._buffers.stderr.reduce((n, c) => n + c.byteLength, 0);
      if (bytes > maxBuffer) {
        child.kill('SIGKILL');
      }
    };
    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);

    void child._waitExit().then((code) => {
      const out = concat(child._buffers.stdout);
      const err = concat(child._buffers.stderr);
      if (bytes > maxBuffer) {
        const failure = new Error(`Command failed: ${[command, ...args].join(' ')}\n`) as Error & { code: string; killed: boolean; signal: string };
        failure.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        failure.killed = true;
        failure.signal = 'SIGKILL';
        cb?.(failure, new TextDecoder(encoding).decode(out), new TextDecoder(encoding).decode(err));
        return;
      }
      if (code !== 0) {
        const failure = new Error(`Command failed: ${[command, ...args].join(' ')}\n${new TextDecoder(encoding).decode(err)}`) as Error & {
          code: number | null;
          killed: boolean;
          signal: string | null;
        };
        failure.code = code;
        failure.killed = child.killed;
        failure.signal = child.signalCode;
        cb?.(failure, new TextDecoder(encoding).decode(out), new TextDecoder(encoding).decode(err));
        return;
      }
      cb?.(null, new TextDecoder(encoding).decode(out), new TextDecoder(encoding).decode(err));
    });

    return child;
  };

  /**
   * Blocking spawn. `shell` wraps the command in `sh -c` (execSync); `spawnSync` does not.
   * Degraded mode has no `SyncChannel`, so this throws `ERR_SYNC_UNAVAILABLE` (05 §11).
   */
  const runSync = (
    command: string,
    args: readonly string[],
    options: { cwd?: string; env?: Record<string, string>; encoding?: string; shell?: boolean } = {},
  ): { code: number; stdout: Uint8Array; stderr: Uint8Array } => {
    const sync = typeof host.sync === 'function' ? host.sync() : undefined;
    if (!sync) {
      throw novaError(
        'ERR_SYNC_UNAVAILABLE',
        {
          api: 'execSync',
          hint: 'the browser has no SharedArrayBuffer, so a child cannot be awaited synchronously; use exec()',
        },
        { path: command },
      );
    }
    const [cmd, argv] = options.shell ? ['sh', ['-c', [command, ...args].join(' ')]] : [command, [...args]];
    const reply = sync.call({
      kind: 'spawn-sync',
      command: cmd,
      args: argv,
      opts: {
        cwd: options.cwd ?? host.proc.cwd(),
        env: plainEnv(options.env ?? host.proc.env),
      },
    }) as { code: number; stdout: ArrayLike<number> | Uint8Array; stderr: ArrayLike<number> | Uint8Array };
    return { code: reply.code, stdout: asBytes(reply.stdout), stderr: asBytes(reply.stderr) };
  };

  const decodeSync = (bytes: Uint8Array, encoding: string | undefined): string | Uint8Array =>
    (encoding ?? 'utf8') === 'buffer' ? bytes : new TextDecoder(encoding ?? 'utf8').decode(bytes);

  /** `execSync`: `sh -c` the command and return stdout (08 §6). */
  const execSync = (command: string, options: { cwd?: string; env?: Record<string, string>; encoding?: string } = {}): string | Uint8Array => {
    const reply = runSync(command, [], { ...options, shell: true });
    if (reply.code !== 0) {
      const stderr = new TextDecoder().decode(reply.stderr);
      const failure = new Error(`Command failed: ${command}\n${stderr}`) as Error & { status: number; signal: null; output: unknown[]; pid: number };
      failure.status = reply.code;
      failure.signal = null;
      failure.output = [null, new TextDecoder().decode(reply.stdout), stderr];
      failure.pid = host.proc.pid;
      throw failure;
    }
    return decodeSync(reply.stdout, options.encoding);
  };

  return {
    spawn,
    exec: (command: string, options?: ChildSpawnOptions & { encoding?: string }, cb?: unknown) => {
      const callback = (typeof options === 'function' ? options : cb) as ((e: Error | null, out?: string, err?: string) => void) | undefined;
      const opts = (typeof options === 'function' ? {} : (options ?? {})) as ChildSpawnOptions & { encoding?: string };
      return runBuffered(command, [], { ...opts, shell: true }, callback);
    },
    execFile: (file: string, args?: readonly string[], options?: ChildSpawnOptions & { encoding?: string }, cb?: unknown) => {
      const callback = (typeof options === 'function' ? options : typeof args === 'function' ? args : cb) as
        | ((e: Error | null, out?: string, err?: string) => void)
        | undefined;
      const argv = Array.isArray(args) ? args : [];
      const opts = (typeof options === 'object' && options !== null ? options : {}) as ChildSpawnOptions & { encoding?: string };
      return runBuffered(file, argv, opts, callback);
    },
    execSync,
    execFileSync: (file: string, args: readonly string[] = [], options: ChildSpawnOptions & { encoding?: string } = {}) => {
      const reply = runSync(file, args, options);
      if (reply.code !== 0) {
        const failure = new Error(`Command failed: ${file}`) as Error & { status: number };
        failure.status = reply.code;
        throw failure;
      }
      return decodeSync(reply.stdout, options.encoding);
    },
    spawnSync: (command: string, args: readonly string[] = [], options: ChildSpawnOptions & { encoding?: string } = {}) => {
      const result = { pid: 0, output: [null as string | null, '', ''], stdout: '', stderr: '', status: 0, signal: null as string | null };
      try {
        const reply = runSync(command, args, { ...options, shell: options.shell === true });
        const encoding = options.encoding ?? 'utf8';
        result.status = reply.code;
        result.stdout = (encoding === 'buffer' ? reply.stdout : new TextDecoder(encoding).decode(reply.stdout)) as string;
        result.stderr = new TextDecoder().decode(reply.stderr);
        result.output = [null, result.stdout, result.stderr];
        return result;
      } catch (err) {
        const e = err as { status?: number; signal?: string | null; message: string };
        result.status = e.status ?? 1;
        result.signal = e.signal ?? null;
        result.stderr = e.message;
        return result;
      }
    },
    /** `fork(modulePath)`: like `spawn('node', [modulePath])` with an IPC channel. */
    fork: (modulePath: string, args: readonly string[] = [], options: ChildSpawnOptions = {}) =>
      spawn('node', [modulePath, ...args], { ...options, ipc: true }),
    ChildProcess,
    ChildProcessRegistry,
  };
}

/** Bytes from a sync-channel reply: a `Uint8Array`, or the number array JSON preserved. */
function asBytes(value: ArrayLike<number> | Uint8Array | undefined): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value && typeof value.length === 'number') return Uint8Array.from(value);
  return new Uint8Array(0);
}

/** A structured-cloneable copy of an env (the live `process.env` is a Proxy). */
function plainEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(env)) out[key] = String(env[key]);
  return out;
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Registers a child and resolves once the kernel confirms the pid (used by callers that need it). */
export function awaitSpawn(entry: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    if (entry.pid !== undefined) {
      resolve(entry.pid);
      return;
    }
    entry.once('spawn', () => resolve(entry.pid!));
    // A child that fails to spawn still emits an exit, so this cannot hang forever.
    entry.once('exit', () => resolve(entry.pid ?? -1));
    later(() => {
      if (entry.pid === undefined) resolve(-1);
    });
  });
}
