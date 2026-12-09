/**
 * `ProcessHandle` — public SDK handle returned by `runtime.spawn()` (03 §1, FR-4.1, P4.T2.6).
 *
 * Exposes `pid`, Web Streams (`stdin`, `stdout`, `stderr`, merged `output` with `.text()` and
 * `.lines()`), `exit: Promise<number>`, `kill(signal)`, and `resize(cols, rows)`.
 */
import type { KillOptions, ProcessOutputStream, ProcessSignal, SpawnedProcess } from '../threading/kernel-pipe';

export type { KillOptions, ProcessOutputStream, ProcessSignal };

/**
 * Handle to one running or exited guest process (FR-4.1, 03 §1).
 */
export class ProcessHandle implements SpawnedProcess {
  readonly pid: number;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly output: ProcessOutputStream;
  readonly exit: Promise<number>;
  private readonly inner: SpawnedProcess;

  constructor(inner: SpawnedProcess) {
    this.inner = inner;
    this.pid = inner.pid;
    this.stdin = inner.stdin;
    this.stdout = inner.stdout;
    this.stderr = inner.stderr;
    this.output = inner.output;
    this.exit = inner.exit;
  }

  /** Wraps a kernel {@link SpawnedProcess} in a {@link ProcessHandle} (idempotent). */
  static from(proc: SpawnedProcess): ProcessHandle {
    return proc instanceof ProcessHandle ? proc : new ProcessHandle(proc);
  }

  /** Sends a signal to the process (default `'SIGTERM'`, 08 §5, FR-4.3). */
  kill(signal: ProcessSignal = 'SIGTERM', opts?: KillOptions): boolean {
    return this.inner.kill(signal, opts);
  }

  /** Updates the process's terminal dimensions and delivers `SIGWINCH` (08 §5, FR-10.6). */
  resize(cols: number, rows: number): void {
    this.inner.resize(cols, rows);
  }
}
