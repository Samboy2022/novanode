/**
 * Kernel pipes (64 KiB high-water backpressure, 08 §4, P4.T2.7) and process Web Stream builders
 * (`stdin`, `stdout`, `stderr`, merged `output` with `.text()` / `.lines()`, 03 §1, FR-4.1).
 */
import { PIPE_HIGH_WATER_BYTES } from '../shared/constants';
import type { MessageSignal } from '../shared/protocol';

/** Signals accepted by `ProcessHandle.kill` and `ProcessManager.kill` (08 §5, FR-4.3). */
export type ProcessSignal = MessageSignal | 'SIGKILL' | 'SIGWINCH';

/** Options for signal escalation (`08 §5`, P4.T3.2). */
export interface KillOptions {
  /** Escalate `SIGTERM` (after 2 s) or `SIGINT` (after 3 s) to `SIGKILL` if still alive. */
  force?: boolean;
  /** Custom escalation timeout in milliseconds before sending `SIGKILL`. */
  escalateAfterMs?: number;
}

/** Merged `stdout` + `stderr` stream with convenience readers (03 §1). */
export type ProcessOutputStream = ReadableStream<Uint8Array> & {
  /** Consumes the stream to completion and decodes UTF-8 text. */
  text(): Promise<string>;
  /** Yields UTF-8 lines (`\n` / `\r\n` delimited) as they arrive. */
  lines(): AsyncIterable<string>;
};

/** Kernel-level process handle shape (wrapped by `src/sdk/process-handle.ts`). */
export interface SpawnedProcess {
  readonly pid: number;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly output: ProcessOutputStream;
  readonly exit: Promise<number>;
  kill(signal?: ProcessSignal, opts?: KillOptions): boolean;
  resize(cols: number, rows: number): void;
}

/** Attaches `.text()` and `.lines()` helpers to a `ReadableStream<Uint8Array>` (03 §1). */
export function attachOutputHelpers(stream: ReadableStream<Uint8Array>): ProcessOutputStream {
  const out = stream as ProcessOutputStream;
  out.text = async (): Promise<string> => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const parts: string[] = [];
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        parts.push(decoder.decode(value, { stream: true }));
      }
      parts.push(decoder.decode());
      return parts.join('');
    } finally {
      reader.releaseLock();
    }
  };
  out.lines = async function* (): AsyncGenerator<string, void, undefined> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let carry = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        carry += decoder.decode(value, { stream: true });
        let nl = carry.indexOf('\n');
        while (nl !== -1) {
          const raw = carry.slice(0, nl);
          carry = carry.slice(nl + 1);
          yield raw.endsWith('\r') ? raw.slice(0, -1) : raw;
          nl = carry.indexOf('\n');
        }
      }
      carry += decoder.decode();
      if (carry.length > 0) {
        yield carry.endsWith('\r') ? carry.slice(0, -1) : carry;
      }
    } finally {
      reader.releaseLock();
    }
  };
  return out;
}

/** Controller returned to `ProcessManager` to feed a process's stdio streams and exit promise. */
export interface ProcessStdioController {
  readonly handle: SpawnedProcess;
  pushStdout(chunk: Uint8Array): void;
  pushStderr(chunk: Uint8Array): void;
  finish(exitCode: number): void;
  /** Bytes dropped from each unread stream (review fix #3). */
  droppedBytes(): { stdout: number; stderr: number; output: number };
}

/**
 * Most unread bytes kept per output stream. A stream nobody reads (e.g. `stderr` when the caller
 * only reads `output`) keeps the newest bytes up to this cap and drops older ones, so a
 * long-running process cannot grow kernel memory without limit (review fix #3).
 */
export const UNREAD_OUTPUT_CAP_BYTES = 1024 * 1024;

/** A pull-based output stream with a bounded queue of unread chunks. */
class BoundedOutput {
  readonly stream: ReadableStream<Uint8Array>;
  /** Bytes dropped because they were never read in time (diagnostics). */
  dropped = 0;
  private readonly queue: Uint8Array[] = [];
  private bytes = 0;
  private closed = false;
  private cancelled = false;
  private waiter: (() => void) | null = null;

  constructor(private readonly cap: number) {
    this.stream = new ReadableStream<Uint8Array>(
      {
        pull: async (c) => {
          while (this.queue.length === 0 && !this.closed && !this.cancelled) {
            await new Promise<void>((resolve) => {
              this.waiter = resolve;
            });
          }
          const next = this.queue.shift();
          if (next) {
            this.bytes -= next.byteLength;
            c.enqueue(next);
          } else if (!this.cancelled) {
            c.close();
          }
        },
        cancel: () => {
          this.cancelled = true;
          this.queue.length = 0;
          this.bytes = 0;
          this.wake();
        },
      },
      { highWaterMark: 0 },
    );
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  push(chunk: Uint8Array): void {
    if (this.closed || this.cancelled) return;
    this.queue.push(chunk);
    this.bytes += chunk.byteLength;
    while (this.bytes > this.cap && this.queue.length > 1) {
      const old = this.queue.shift()!;
      this.bytes -= old.byteLength;
      this.dropped += old.byteLength;
    }
    this.wake();
  }

  close(): void {
    this.closed = true;
    this.wake();
  }
}

/** Builds the four Web Streams and exit promise for one spawned process. */
export function createProcessStdio(opts: {
  pid: number;
  onStdinData: (chunk: Uint8Array) => void | Promise<void>;
  onStdinEof: () => void;
  onKill: (signal?: ProcessSignal, killOpts?: KillOptions) => boolean;
  onResize: (cols: number, rows: number) => void;
  /** Unread-bytes cap per output stream (default {@link UNREAD_OUTPUT_CAP_BYTES}). */
  unreadCapBytes?: number;
}): ProcessStdioController {
  const cap = opts.unreadCapBytes ?? UNREAD_OUTPUT_CAP_BYTES;
  const out = new BoundedOutput(cap);
  const err = new BoundedOutput(cap);
  const merged = new BoundedOutput(cap);
  let finished = false;
  const stdout = out.stream;
  const stderr = err.stream;
  const output = attachOutputHelpers(merged.stream);

  const stdin = new WritableStream<Uint8Array>(
    {
      async write(chunk) {
        if (finished) return;
        await opts.onStdinData(chunk);
      },
      close() {
        if (!finished) opts.onStdinEof();
      },
      abort() {
        if (!finished) opts.onStdinEof();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: PIPE_HIGH_WATER_BYTES }),
  );

  let resolveExit!: (code: number) => void;
  const exit = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  const handle: SpawnedProcess = {
    pid: opts.pid,
    stdin,
    stdout,
    stderr,
    output,
    exit,
    kill: (signal, killOpts) => opts.onKill(signal, killOpts),
    resize: (cols, rows) => opts.onResize(cols, rows),
  };

  return {
    handle,
    pushStdout(chunk: Uint8Array) {
      if (finished || chunk.byteLength === 0) return;
      out.push(chunk);
      merged.push(chunk.slice()); // separate copy: readers of one stream cannot alter the other
    },
    pushStderr(chunk: Uint8Array) {
      if (finished || chunk.byteLength === 0) return;
      err.push(chunk);
      merged.push(chunk.slice());
    },
    finish(exitCode: number) {
      if (finished) return;
      finished = true;
      out.close();
      err.close();
      merged.close();
      resolveExit(exitCode);
    },
    droppedBytes() {
      return { stdout: out.dropped, stderr: err.dropped, output: merged.dropped };
    },
  };
}

/**
 * In-kernel byte pipe with configurable high-water backpressure (default 64 KiB, 08 §4, P4.T2.7).
 * Used to connect stdout of process A to stdin of process B in shell pipelines.
 */
export class KernelPipe {
  readonly highWaterBytes: number;
  readonly writable: WritableStream<Uint8Array>;
  readonly readable: ReadableStream<Uint8Array>;

  private readonly queue: Uint8Array[] = [];
  private bytes = 0;
  private isPaused = false;
  private writerDone = false;
  private readerCancelled = false;
  private readonly drainWaiters: Array<() => void> = [];
  private readonly dataWaiters: Array<() => void> = [];

  constructor(highWaterBytes: number = PIPE_HIGH_WATER_BYTES) {
    if (!Number.isInteger(highWaterBytes) || highWaterBytes <= 0) {
      throw new RangeError('highWaterBytes must be a positive integer');
    }
    this.highWaterBytes = highWaterBytes;

    this.writable = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        if (this.readerCancelled || chunk.byteLength === 0) return;
        this.queue.push(chunk);
        this.bytes += chunk.byteLength;
        this.wakeReaders();
        if (this.bytes >= this.highWaterBytes && !this.readerCancelled) {
          this.isPaused = true;
          await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
        }
      },
      close: () => {
        this.writerDone = true;
        this.wakeReaders();
      },
      abort: () => {
        this.writerDone = true;
        this.wakeReaders();
      },
    });

    this.readable = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          while (this.queue.length === 0 && !this.writerDone && !this.readerCancelled) {
            await new Promise<void>((resolve) => this.dataWaiters.push(resolve));
          }
          if (this.readerCancelled) return;
          const next = this.queue.shift();
          if (next) {
            this.bytes -= next.byteLength;
            controller.enqueue(next);
            if (this.bytes < this.highWaterBytes) {
              this.isPaused = false;
              this.wakeWriters();
            }
          }
          if (this.queue.length === 0 && this.writerDone) {
            try {
              controller.close();
            } catch {
              // Ignore if already closed.
            }
          }
        },
        cancel: () => {
          this.readerCancelled = true;
          this.queue.length = 0;
          this.bytes = 0;
          this.isPaused = false;
          this.wakeWriters();
          this.wakeReaders();
        },
      },
      { highWaterMark: 0 },
    );
  }

  /** Unread bytes currently buffered in the pipe. */
  get bufferedBytes(): number {
    return this.bytes;
  }

  /** True while producers are paused waiting for the consumer to drain below `highWaterBytes`. */
  get paused(): boolean {
    return this.isPaused;
  }

  /** True once the writer closed or the reader cancelled. */
  get closed(): boolean {
    return this.writerDone || this.readerCancelled;
  }

  private wakeReaders(): void {
    while (this.dataWaiters.length > 0) this.dataWaiters.shift()?.();
  }

  private wakeWriters(): void {
    while (this.drainWaiters.length > 0) this.drainWaiters.shift()?.();
  }
}

/**
 * Connects `source.stdout` to `target.stdin` through a 64 KiB backpressured {@link KernelPipe}
 * (08 §4). Propagates EOF when `source` finishes and ignores broken-pipe errors if `target` exits
 * early.
 */
export async function pipeProcesses(
  source: Pick<SpawnedProcess, 'stdout'>,
  target: Pick<SpawnedProcess, 'stdin'>,
  highWaterBytes: number = PIPE_HIGH_WATER_BYTES,
): Promise<void> {
  const pipe = new KernelPipe(highWaterBytes);
  const upstream = source.stdout.pipeTo(pipe.writable).catch(() => {});
  const downstream = pipe.readable.pipeTo(target.stdin).catch(() => {});
  await Promise.all([upstream, downstream]);
}
