/**
 * `node:console` (10 §2, S6.1).
 *
 * Node's `Console` writes formatted text to streams it is given; the global `console` writes to
 * `process.stdout`/`process.stderr`. Both are provided here, formatting with Node's own `util.format`
 * so `console.log('%s', x)`, `%o`, `%j` and the specifier rules match exactly.
 *
 * The worker's `setupGlobals` already installs a minimal `console` (it must exist before any builtin
 * loads); this module is the **complete** one and is what `require('node:console')` and the upgraded
 * global both point at (see `installConsoleGlobals`).
 */
import { format, inspect } from 'node-inspect-extracted';
import type { PolyfillHost } from '../index';

/** A stream `Console` can write to (Node's shape: `write(string)`). */
export interface ConsoleStream {
  write(chunk: string): boolean;
}

/** What the console polyfill needs. */
export type ConsoleHost = PolyfillHost;

/** The `node:console` module exports. */
export interface ConsoleBuiltin {
  Console: new (stdout: ConsoleStream, stderr?: ConsoleStream, ignoreErrors?: boolean) => NodeConsole;
  log: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  dir: (value: unknown, opts?: Record<string, unknown>) => void;
  table: (tabularData?: unknown, properties?: readonly string[]) => void;
  trace: (...args: unknown[]) => void;
  assert: (value: unknown, ...args: unknown[]) => void;
  group: (...args: unknown[]) => void;
  groupCollapsed: (...args: unknown[]) => void;
  groupEnd: () => void;
  time: (label?: string) => void;
  timeEnd: (label?: string) => void;
  timeLog: (label?: string, ...args: unknown[]) => void;
  count: (label?: string) => void;
  countReset: (label?: string) => void;
  clear: () => void;
  profile: (...args: unknown[]) => void;
  profileEnd: (...args: unknown[]) => void;
  timeStamp: (label?: string) => void;
}

/**
 * Node's `Console` class: formatting, `count`/`time` state, `group` indent and `table`.
 *
 * `ignoreErrors` matches Node: a throwing `inspect` (a cycle with a getter that throws) is swallowed
 * instead of crashing the process.
 */
export class NodeConsole {
  private readonly stdout: ConsoleStream;
  private readonly stderr: ConsoleStream;
  private readonly ignoreErrors: boolean;
  private readonly counts = new Map<string, number>();
  private readonly timers = new Map<string, number>();
  private groupIndent = 0;

  constructor(stdout: ConsoleStream, stderr: ConsoleStream = stdout, ignoreErrors = true) {
    this.stdout = stdout;
    this.stderr = stderr;
    this.ignoreErrors = ignoreErrors;
  }

  log(...args: unknown[]): void {
    this.write(this.stdout, args);
  }

  info(...args: unknown[]): void {
    this.write(this.stdout, args);
  }

  debug(...args: unknown[]): void {
    this.write(this.stdout, args);
  }

  warn(...args: unknown[]): void {
    this.write(this.stderr, args);
  }

  error(...args: unknown[]): void {
    this.write(this.stderr, args);
  }

  dir(value: unknown, opts: Record<string, unknown> = {}): void {
    this.write(this.stdout, [inspect(value, opts)]);
  }

  trace(...args: unknown[]): void {
    const head = format('Trace', ...args);
    const stack = new Error().stack ?? '';
    // Drop the "Error" header and this method's own frame, keeping guest frames.
    const frames = stack
      .split('\n')
      .slice(1)
      .filter((line) => !line.includes('node:console') && !line.includes('polyfills/node/console'))
      .map((line) => `    at${line.replace(/^\s*at/, '')}`)
      .join('\n');
    this.write(this.stderr, [`${head}\n${frames}`]);
  }

  assert(value: unknown, ...args: unknown[]): void {
    if (value) return;
    const msg = args.length === 0 ? 'Assertion failed' : format(...(args as [string, ...unknown[]]));
    // `console.assert(false)` still prints something, unlike a no-op; Node prefixes it.
    this.write(this.stderr, [msg.startsWith('Assertion failed') ? msg : `Assertion failed: ${msg}`]);
  }

  group(...args: unknown[]): void {
    if (args.length > 0) this.write(this.stdout, args);
    this.groupIndent += 2;
  }

  groupCollapsed(...args: unknown[]): void {
    this.group(...args);
  }

  groupEnd(): void {
    this.groupIndent = Math.max(0, this.groupIndent - 2);
  }

  time(label = 'default'): void {
    if (this.timers.has(label)) {
      this.write(this.stderr, [`Warning: Label '${label}' already exists for console.time()`]);
      return;
    }
    this.timers.set(label, performance.now());
  }

  timeEnd(label = 'default'): void {
    const started = this.timers.get(label);
    if (started === undefined) {
      this.write(this.stderr, [`Warning: No such label '${label}' for console.timeEnd()`]);
      return;
    }
    this.timers.delete(label);
    this.write(this.stdout, [`${label}: ${formatDuration(performance.now() - started)}`]);
  }

  timeLog(label = 'default', ...args: unknown[]): void {
    const started = this.timers.get(label);
    if (started === undefined) {
      this.write(this.stderr, [`Warning: No such label '${label}' for console.timeLog()`]);
      return;
    }
    this.write(this.stdout, [`${label}: ${formatDuration(performance.now() - started)}`, ...args]);
  }

  count(label = 'default'): void {
    const next = (this.counts.get(label) ?? 0) + 1;
    this.counts.set(label, next);
    this.write(this.stdout, [`${label}: ${next}`]);
  }

  countReset(label = 'default'): void {
    if (!this.counts.has(label)) {
      this.write(this.stderr, [`Warning: Count for '${label}' does not exist`]);
      return;
    }
    this.counts.delete(label);
  }

  /** No terminal to clear; Node writes the escape sequence, so we match that. */
  clear(): void {
    this.stdout.write('\u001b[1;1H\u001b[0J');
  }

  profile(): void {
    // DevTools profiling is not reachable from a guest worker; accepted and ignored (10 §2).
  }

  profileEnd(): void {
    // as above
  }

  timeStamp(): void {
    // as above
  }

  table(tabularData?: unknown, properties?: readonly string[]): void {
    this.write(this.stdout, [renderTable(tabularData, properties)]);
  }

  private write(stream: ConsoleStream, args: unknown[]): void {
    let text: string;
    try {
      text = args.length === 0 ? '' : format(...(args as [string, ...unknown[]]));
    } catch (err) {
      if (!this.ignoreErrors) throw err;
      text = '[inspect threw]';
    }
    const indent = ' '.repeat(this.groupIndent);
    stream.write(`${indent}${text}\n`);
  }
}

function formatDuration(ms: number): string {
  if (ms >= 1000) {
    const s = ms / 1000;
    return `${Math.floor(s / 60) > 0 ? `${Math.floor(s / 60)}:` : ''}${(s % 60).toFixed(3)}s`;
  }
  return `${ms.toFixed(3)}ms`;
}

/** `console.table` output, matching Node's layout for arrays of objects and plain records. */
function renderTable(tabularData: unknown, properties?: readonly string[]): string {
  if (tabularData === null || typeof tabularData !== 'object') return '';
  const rows: Array<[string, Record<string, unknown>]> = [];
  if (Array.isArray(tabularData)) {
    tabularData.forEach((row, i) => {
      if (row !== null && typeof row === 'object') rows.push([String(i), row as Record<string, unknown>]);
    });
  } else {
    for (const [key, value] of Object.entries(tabularData as Record<string, unknown>)) {
      if (value !== null && typeof value === 'object') rows.push([key, value as Record<string, unknown>]);
    }
  }
  if (rows.length === 0) return '';

  const columnSet = new Set<string>(properties ?? []);
  if (!properties) {
    for (const [, row] of rows) for (const key of Object.keys(row)) columnSet.add(key);
  }
  const columns = ['(index)', ...columnSet];
  const cells = rows.map(([index, row]) => [index, ...columns.slice(1).map((c) => formatCell(row[c]))]);
  const widths = columns.map((name) => Math.max(name.length, ...cells.map((r) => r[columns.indexOf(name)]!.length)));

  const line = (left: string, mid: string, right: string, fill = '─'): string =>
    left + widths.map((w) => fill.repeat(w + 2)).join(mid) + right;
  const renderRow = (values: string[]): string =>
    `│${values.map((v, i) => ` ${v.padEnd(widths[i]!)} `).join('│')}│`;

  const out = [line('┌', '┬', '┐'), renderRow(columns), line('├', '┼', '┤')];
  for (const row of cells) out.push(renderRow(row));
  out.push(line('└', '┴', '┘'));
  return out.join('\n');
}

function formatCell(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object') return inspect(value, { depth: 0 });
  return String(value);
}

/**
 * Builds `node:console` and upgrades the global `console` to the same instance, so
 * `require('node:console').log` and the global `console.log` behave identically.
 */
export function createConsoleBuiltin(host: ConsoleHost): ConsoleBuiltin {
  const proc = host.process;
  const proto = NodeConsole.prototype as unknown as Record<string, unknown>;
  const instance = new NodeConsole(proc.stdout as ConsoleStream, proc.stderr as ConsoleStream);

  const bound = (name: keyof NodeConsole): ((...a: unknown[]) => void) =>
    (instance[name] as (...a: unknown[]) => void).bind(instance);

  const builtin: ConsoleBuiltin = {
    Console: NodeConsole as unknown as ConsoleBuiltin['Console'],
    log: bound('log'),
    info: bound('info'),
    debug: bound('debug'),
    warn: bound('warn'),
    error: bound('error'),
    dir: bound('dir'),
    table: bound('table'),
    trace: bound('trace'),
    assert: bound('assert'),
    group: bound('group'),
    groupCollapsed: bound('groupCollapsed'),
    groupEnd: bound('groupEnd'),
    time: bound('time'),
    timeEnd: bound('timeEnd'),
    timeLog: bound('timeLog'),
    count: bound('count'),
    countReset: bound('countReset'),
    clear: bound('clear'),
    profile: bound('profile'),
    profileEnd: bound('profileEnd'),
    timeStamp: bound('timeStamp'),
  };
  void proto;

  // The global console is what guest code actually calls; make it the complete implementation.
  host.scope.console = builtin;
  return builtin;
}
