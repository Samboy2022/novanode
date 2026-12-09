/**
 * Node-style error output (09 §7, FR-5.8, P5.T6.4).
 *
 * - {@link formatUncaught}: what Node prints for an uncaught exception or unhandled rejection —
 *   code frame (`file:line`, source line, caret), the stack, extra properties, `Node.js v22.12.0`.
 * - {@link parseStackFrames}: V8 (`at fn (file:line:col)`) and Firefox/WebKit (`fn@file:line:col`).
 * - {@link installStackShims}: `Error.captureStackTrace` where the engine lacks it.
 */
import { NODE_VERSION } from '../shared/constants';

/** One parsed stack frame. */
export interface StackFrame {
  fn: string;
  file: string;
  line: number;
  column: number;
}

/** Location attached to `SyntaxError`s raised by the transform pipeline. */
export interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

/** Symbol under which transform errors carry their {@link SourceLocation}. */
export const SOURCE_LOCATION = Symbol.for('novanode.sourceLocation');

const V8_FRAME = /^\s*at (?:(.*?) \()?(.*?):(\d+):(\d+)\)?$/;
const GECKO_FRAME = /^(.*?)@(.*?):(\d+):(\d+)$/;

/** Converts `file:///x` to `/x` (Node prints plain paths for CommonJS frames). */
export function displayPath(file: string): string {
  if (!file.startsWith('file://')) return file;
  try {
    return decodeURIComponent(new URL(file).pathname);
  } catch {
    return file;
  }
}

/** Parses the frames of an `Error.stack` string (any engine). */
export function parseStackFrames(stack: string): StackFrame[] {
  const out: StackFrame[] = [];
  for (const line of stack.split('\n')) {
    const m = V8_FRAME.exec(line) ?? GECKO_FRAME.exec(line);
    if (!m) continue;
    out.push({ fn: m[1] ?? '', file: m[2]!, line: Number(m[3]), column: Number(m[4]) });
  }
  return out;
}

/** True when `stack` is in V8's format (`    at …`). */
function isV8Stack(stack: string): boolean {
  return /\n\s+at /.test(stack);
}

/** Minimal `util.inspect` for error properties and thrown primitives. */
export function inspectValue(v: unknown): string {
  if (typeof v === 'string') return `'${v.replace(/'/g, "\\'")}'`;
  if (typeof v === 'bigint') return `${v}n`;
  if (v === null || typeof v !== 'object') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return Object.prototype.toString.call(v);
  }
}

/** True for frames of NovaNode itself (the worker bundle is served over http(s); guest files are VFS paths). */
function isRuntimeFrame(line: string): boolean {
  return /(?:\(|@|at )(?:https?|blob):/.test(line) || /^\s*at <anonymous>\.next \(<anonymous>\)$/.test(line);
}

/**
 * `err.stack` in Node's format for uncaught-error output: V8 frames kept as they are, Gecko/WebKit
 * frames rewritten to `at fn (file:line:col)`, and frames of the runtime itself left out.
 */
export function nodeStyleStack(err: Error): string {
  const stack = typeof err.stack === 'string' ? err.stack : '';
  const head = `${err.name}: ${err.message}`;
  if (!stack) return head;
  if (isV8Stack(stack)) return stack.split('\n').filter((l) => !isRuntimeFrame(l)).join('\n');
  const frames = stack.split('\n').filter((l) => !isRuntimeFrame(l)).map((l) => parseStackFrames(l)[0]).filter((f) => f !== undefined);
  return [head, ...frames.map((f) => `    at ${f.fn ? `${f.fn} (` : ''}${f.file}:${f.line}:${f.column}${f.fn ? ')' : ''}`)].join('\n');
}

function extraProps(err: object): string {
  const keys = Object.keys(err).filter((k) => k !== 'stack' && k !== 'message');
  if (keys.length === 0) return '';
  return ` {\n${keys.map((k) => `  ${/^[A-Za-z_$][\w$]*$/.test(k) ? k : `'${k}'`}: ${inspectValue((err as Record<string, unknown>)[k])}`).join(',\n')}\n}`;
}

/** Reads one source line for a code frame. */
export type SourceLookup = (file: string) => string | undefined;

function codeFrame(loc: SourceLocation, lookup: SourceLookup, caretAtThrow: boolean): string {
  const src = lookup(loc.file);
  if (src === undefined) return '';
  const lineText = src.split(/\r?\n/)[loc.line - 1];
  if (lineText === undefined) return '';
  let col = Math.max(0, loc.column);
  if (caretAtThrow) {
    const t = lineText.lastIndexOf('throw', col);
    if (t !== -1) col = t;
  }
  return `${displayPath(loc.file)}:${loc.line}\n${lineText}\n${' '.repeat(col)}^\n\n`;
}

/** Where to point the code frame: the transform location or the first guest frame. */
function errorLocation(err: unknown, isGuestFile: (file: string) => boolean): { loc: SourceLocation; fromStack: boolean } | null {
  if (err !== null && typeof err === 'object') {
    const attached = (err as Record<symbol, SourceLocation | undefined>)[SOURCE_LOCATION];
    if (attached) return { loc: attached, fromStack: false };
    const stack = (err as { stack?: unknown }).stack;
    if (typeof stack === 'string') {
      const frame = parseStackFrames(stack).find((f) => isGuestFile(f.file));
      if (frame) return { loc: { file: frame.file, line: frame.line, column: frame.column - 1 }, fromStack: true };
    }
  }
  return null;
}

/** Options for {@link formatUncaught}. */
export interface FormatUncaughtOptions {
  lookup: SourceLookup;
  /** True for files that belong to guest code (code frames are only shown for these). */
  isGuestFile: (file: string) => boolean;
  /** Characters the engine inserted before column 0 of line 1 of `file` (wrapper prefix). */
  line1Offset?: (file: string) => number;
}

/** Text Node prints to stderr for an uncaught exception (`fromPromise` = unhandled rejection). */
export function formatUncaught(err: unknown, fromPromise: boolean, opts: FormatUncaughtOptions): string {
  const footer = `\nNode.js ${NODE_VERSION}\n`;
  if (!(err instanceof Error) && !(err !== null && typeof err === 'object' && 'stack' in err)) {
    if (fromPromise) {
      return (
        'node:internal/process/promises:394\n    triggerUncaughtException(err, true /* fromPromise */);\n    ^\n\n' +
        '[UnhandledPromiseRejection: This error originated either by throwing inside of an async function without a catch block, ' +
        `or by rejecting a promise which was not handled with .catch(). The promise rejected with the reason "${String(err)}".] {\n` +
        "  code: 'ERR_UNHANDLED_REJECTION'\n}\n" +
        footer
      );
    }
    return `Uncaught ${inspectValue(err)}\n(Use \`node --trace-uncaught ...\` to show where the exception was thrown)\n${footer}`;
  }
  const e = err as Error;
  let frame = '';
  const where = errorLocation(e, opts.isGuestFile);
  if (where) {
    const loc = { ...where.loc };
    if (where.fromStack && loc.line === 1) loc.column = Math.max(0, loc.column - (opts.line1Offset?.(loc.file) ?? 0));
    frame = codeFrame(loc, opts.lookup, where.fromStack && !fromPromise);
  }
  return `${frame}${nodeStyleStack(e)}${extraProps(e)}\n${footer}`;
}

/** `Error.captureStackTrace` shim for engines without it (09 §7). */
export function installStackShims(ErrorCtor: ErrorConstructor = Error): void {
  const E = ErrorCtor as ErrorConstructor & { captureStackTrace?: (obj: object, fn?: unknown) => void; stackTraceLimit?: number };
  if (typeof E.captureStackTrace !== 'function') {
    E.captureStackTrace = (obj: object) => {
      const stack = new ErrorCtor().stack ?? '';
      const lines = stack.split('\n');
      const target = obj as { name?: string; message?: string; stack?: string };
      const head = `${target.name ?? 'Error'}${target.message ? `: ${target.message}` : ''}`;
      Object.defineProperty(obj, 'stack', { value: [head, ...lines.slice(2)].join('\n'), writable: true, configurable: true });
    };
  }
  if (typeof E.stackTraceLimit !== 'number') E.stackTraceLimit = 10;
}
