/**
 * `node:tty` (10 §2, S6.3).
 *
 * `isatty` is true only for a process attached to a terminal, which the kernel decides per spawn
 * (`WorkerProcessPlaceholder.configure` sets `stdout.isTTY`). `getColorDepth` reports 24-bit because
 * the terminal is xterm.js, which does truecolor; packages branch on this to decide whether to emit
 * colour, so being honest here avoids both grey output and unsupported escapes.
 */
import type { PolyfillHost } from '../index';

/** `node:tty` exports. */
export interface TtyBuiltin {
  isatty(fd: number): boolean;
  ReadStream: unknown;
  WriteStream: unknown;
}

/** What `tty` needs: the live process (for the stdio TTY flags). */
export type TtyHost = PolyfillHost;

/**
 * Builds `node:tty`.
 *
 * Node's `tty.WriteStream` and `tty.ReadStream` are constructible classes; guests rarely construct
 * them (they use `process.stdout`), but a package that does `instanceof tty.WriteStream` must not
 * crash, so the process's own stdio objects are exposed as the classes' prototypes.
 */
export function createTtyBuiltin(host: TtyHost): TtyBuiltin {
  const proc = host.process as unknown as {
    stdout?: { isTTY?: boolean; getColorDepth?: () => number; hasColors?: () => boolean };
    stderr?: { isTTY?: boolean; getColorDepth?: () => number; hasColors?: () => boolean };
    stdin?: { isTTY?: boolean };
  };

  return {
    isatty(fd: number): boolean {
      if (fd === 0) return proc.stdin?.isTTY === true;
      if (fd === 1) return proc.stdout?.isTTY === true;
      if (fd === 2) return proc.stderr?.isTTY === true;
      return false;
    },
    ReadStream: Object.getPrototypeOf(proc.stdin ?? {}).constructor,
    WriteStream: Object.getPrototypeOf(proc.stdout ?? {}).constructor,
  };
}

/**
 * Adds the `tty.WriteStream` colour API to a stdio stream (10 §2): `getColorDepth() === 24`,
 * `getWindowSize()`, `hasColors()`.
 *
 * Called by the stdio construction path so `process.stdout.getColorDepth()` works before any guest
 * code requires `tty`.
 */
export function decorateTtyStream(stream: Record<string, unknown>, isTTY: boolean): void {
  if (typeof stream.getColorDepth !== 'function') {
    stream.getColorDepth = (): number => (isTTY ? 24 : 1);
  }
  if (typeof stream.hasColors !== 'function') {
    stream.hasColors = (): boolean => isTTY;
  }
  if (typeof stream.getWindowSize !== 'function') {
    stream.getWindowSize = (): [number, number] => [Number(stream.columns ?? 80), Number(stream.rows ?? 24)];
  }
  if (typeof stream.clearLine !== 'function') {
    // Cursor control is the terminal's job; a guest calling these expects no return value.
    stream.clearLine = (): boolean => true;
    stream.clearScreenDown = (): boolean => true;
    stream.cursorTo = (): boolean => true;
    stream.moveCursor = (): boolean => true;
  }
}
