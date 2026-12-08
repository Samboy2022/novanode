/**
 * Ring-buffer logger shared by every subsystem (FR-14.1, 05 §3, S1.4).
 *
 * - Levels `debug < info < warn < error`; entries below the logger's level are dropped.
 * - One ring buffer (default 5,000 entries) per root logger, shared by all `child(area)` loggers.
 * - No `console` output from library code: hosts attach sinks (`addSink`) to forward entries.
 */
import type { NovaErrorJSON } from './errors';

/** Log levels, lowest first. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** One structured log entry. */
export interface LogEntry {
  /** `Date.now()` when logged. */
  time: number;
  level: LogLevel;
  /** Subsystem, e.g. `vfs`, `vfs.watch`, `kernel`. */
  area: string;
  msg: string;
  /** Process the entry is about, if any. */
  pid?: number;
  data?: unknown;
}

/** Receives every entry that passes the level filter. Must not throw. */
export type LogSink = (entry: LogEntry) => void;

/** Crash report produced when a worker dies (FR-14.3, S4.5). */
export interface CrashReport {
  pid: number;
  command: string;
  time: number;
  error: NovaErrorJSON;
  /** Modules the worker was loading or running (most recent last). */
  recentModules: string[];
  /** The last 200 log lines (FR-14.3). */
  logs: LogEntry[];
}

/** Default ring buffer capacity (FR-14.1). */
export const LOG_BUFFER_SIZE = 5000;

class RingBuffer {
  private readonly items: Array<LogEntry | undefined>;
  private next = 0;
  private count = 0;

  constructor(readonly capacity: number) {
    this.items = new Array<LogEntry | undefined>(capacity);
  }

  push(entry: LogEntry): void {
    this.items[this.next] = entry;
    this.next = (this.next + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;
  }

  /** Oldest first; at most `limit` most recent entries. */
  toArray(limit = this.count): LogEntry[] {
    const n = Math.min(limit, this.count);
    const out: LogEntry[] = [];
    for (let i = n; i > 0; i--) {
      const entry = this.items[(this.next - i + this.capacity) % this.capacity];
      if (entry) out.push(entry);
    }
    return out;
  }

  clear(): void {
    this.items.fill(undefined);
    this.next = 0;
    this.count = 0;
  }

  get size(): number {
    return this.count;
  }
}

interface SharedState {
  level: LogLevel;
  buffer: RingBuffer;
  sinks: Set<LogSink>;
  clock: () => number;
}

/** Options for {@link Logger.create}. */
export interface LoggerOptions {
  /** Minimum level recorded (default `'warn'`, 06 §8 `logLevel`). */
  level?: LogLevel;
  /** Ring buffer capacity (default {@link LOG_BUFFER_SIZE}). */
  capacity?: number;
  clock?: () => number;
}

/**
 * Structured logger. Create one root with {@link Logger.create}, then `logger.child('vfs')`.
 */
export class Logger {
  private constructor(
    private readonly state: SharedState,
    /** Area name of this logger (`''` for the root). */
    readonly area: string,
  ) {}

  /** Creates a root logger with its own ring buffer. */
  static create(opts: LoggerOptions = {}): Logger {
    const capacity = opts.capacity ?? LOG_BUFFER_SIZE;
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('Logger capacity must be a positive integer');
    return new Logger(
      { level: opts.level ?? 'warn', buffer: new RingBuffer(capacity), sinks: new Set(), clock: opts.clock ?? Date.now },
      '',
    );
  }

  /** A logger for a subsystem; shares level, buffer and sinks. Nested: `child('vfs').child('watch')` → `vfs.watch`. */
  child(area: string): Logger {
    return new Logger(this.state, this.area ? `${this.area}.${area}` : area);
  }

  /** Current minimum level (shared by the whole tree). */
  get level(): LogLevel {
    return this.state.level;
  }

  /** Changes the minimum level for the whole logger tree. */
  setLevel(level: LogLevel): void {
    this.state.level = level;
  }

  /** True if entries at `level` are recorded. Use to skip building expensive `data`. */
  isEnabled(level: LogLevel): boolean {
    return LEVEL_RANK[level] >= LEVEL_RANK[this.state.level];
  }

  debug(msg: string, data?: unknown, pid?: number): void {
    this.log('debug', msg, data, pid);
  }

  info(msg: string, data?: unknown, pid?: number): void {
    this.log('info', msg, data, pid);
  }

  warn(msg: string, data?: unknown, pid?: number): void {
    this.log('warn', msg, data, pid);
  }

  error(msg: string, data?: unknown, pid?: number): void {
    this.log('error', msg, data, pid);
  }

  /** Records one entry if `level` passes the filter, then forwards it to every sink. */
  log(level: LogLevel, msg: string, data?: unknown, pid?: number): void {
    if (!this.isEnabled(level)) return;
    const entry: LogEntry = { time: this.state.clock(), level, area: this.area, msg };
    if (pid !== undefined) entry.pid = pid;
    if (data !== undefined) entry.data = data;
    this.state.buffer.push(entry);
    for (const sink of this.state.sinks) {
      try {
        sink(entry);
      } catch {
        // A failing sink must never break the subsystem that logged.
      }
    }
  }

  /** Entries oldest-first, optionally only the last `limit` (e.g. 200 for crash reports). */
  entries(limit?: number): LogEntry[] {
    return this.state.buffer.toArray(limit);
  }

  /** Number of entries currently held. */
  get size(): number {
    return this.state.buffer.size;
  }

  /** Ring buffer capacity. */
  get capacity(): number {
    return this.state.buffer.capacity;
  }

  /** Empties the ring buffer. */
  clear(): void {
    this.state.buffer.clear();
  }

  /** Adds a sink; returns a function that removes it. */
  addSink(sink: LogSink): () => void {
    this.state.sinks.add(sink);
    return () => this.state.sinks.delete(sink);
  }
}
