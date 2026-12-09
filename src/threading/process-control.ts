/**
 * `ProcessControl` shared region (05 §4.2, P3.T4.6): 4 KiB per process, written by the kernel and
 * read by the worker without messages. Used by signals (S4.3: Ctrl-C while a worker is blocked in
 * a sync call), stdin readiness and terminal size.
 *
 * Kernel half only stores and notifies (golden rule 2). Full mode only; degraded mode has no
 * shared memory, so signals and resizes travel as `signal` / `resize` messages (08 §8.1).
 */
import { PROCESS_CONTROL_BYTES } from '../shared/constants';

/** Int32 word indices. */
export const PC = {
  INTERRUPT: 0,
  STDIN_READY: 1,
  COLS: 2,
  ROWS: 3,
} as const;

/** One process's control block. */
export class ProcessControl {
  readonly sab: SharedArrayBuffer;
  readonly view: Int32Array;

  /** Wraps an existing block (worker side) or allocates a new one (kernel side). */
  constructor(sab?: SharedArrayBuffer, size: { cols: number; rows: number } = { cols: 80, rows: 24 }) {
    this.sab = sab ?? new SharedArrayBuffer(PROCESS_CONTROL_BYTES);
    this.view = new Int32Array(this.sab);
    if (!sab) this.resize(size.cols, size.rows);
  }

  /** Raises the interrupt flag (default `2` = SIGINT, 08 §5) and wakes a worker blocked on it. */
  interrupt(signalCode = 2): void {
    Atomics.store(this.view, PC.INTERRUPT, signalCode);
    Atomics.notify(this.view, PC.INTERRUPT);
  }

  /** Worker: current interrupt signal code (`0` = none, `2` = SIGINT). */
  get interruptFlag(): number {
    return Atomics.load(this.view, PC.INTERRUPT);
  }

  /** Worker: true if an interrupt is pending. */
  get interrupted(): boolean {
    return Atomics.load(this.view, PC.INTERRUPT) !== 0;
  }

  /** Worker: consumes a pending interrupt (returns whether there was one). */
  takeInterrupt(): boolean {
    return Atomics.exchange(this.view, PC.INTERRUPT, 0) !== 0;
  }

  /** Kernel: stdin has data (or EOF); wakes a worker blocked in `stdin-read-sync`. */
  signalStdin(): void {
    Atomics.add(this.view, PC.STDIN_READY, 1);
    Atomics.notify(this.view, PC.STDIN_READY);
  }

  /** Kernel: sets the terminal size. */
  resize(cols: number, rows: number): void {
    Atomics.store(this.view, PC.COLS, cols);
    Atomics.store(this.view, PC.ROWS, rows);
  }

  get cols(): number {
    return Atomics.load(this.view, PC.COLS);
  }

  get rows(): number {
    return Atomics.load(this.view, PC.ROWS);
  }
}
