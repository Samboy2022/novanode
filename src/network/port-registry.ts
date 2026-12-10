/**
 * `PortRegistry` (11 §7, S7.1): which process owns which virtual port.
 *
 * Nothing in the browser actually binds a TCP port. `claim` records the owner so `RequestProxy` and
 * in-kernel `http.request` can find it. `listen(0)` takes the first free port at or above 3000.
 * A second claim of the same port is `EADDRINUSE`. There are at most {@link MAX_PORTS} claims.
 */
import { FIRST_AUTO_PORT, MAX_PORTS } from '../shared/constants';
import { systemError } from '../shared/errors';

/** Small emitter so the kernel does not depend on the Node `events` package. */
class Emitter {
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();

  on(event: string, listener: (payload: unknown) => void): this {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener);
    return this;
  }

  emit(event: string, payload?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
  }
}

/** What a claimed port is for (11 §7). */
export type PortKind = 'http' | 'ws' | 'net';

/** One row of {@link PortRegistry.list}. */
export interface PortRecord {
  port: number;
  pid: number;
  kind: PortKind;
  url: string;
}

/** `server-ready` payload (11 §7). */
export interface ServerReadyEvent {
  port: number;
  pid: number;
  url: string;
  kind: PortKind;
}

/** Options for {@link PortRegistry}. */
export interface PortRegistryOptions {
  /** Builds the preview URL stored on each claim. Defaults to `http://127.0.0.1:{port}/`. */
  urlFor?(port: number): string;
}

/**
 * The kernel's table of virtual ports.
 *
 * Emits `server-ready` on a successful claim and `server-close` on release.
 */
export class PortRegistry extends Emitter {
  private readonly byPort = new Map<number, { pid: number; kind: PortKind }>();
  private readonly urlFor: (port: number) => string;

  constructor(opts: PortRegistryOptions = {}) {
    super();
    this.urlFor = opts.urlFor ?? ((port) => `http://127.0.0.1:${port}/`);
  }

  /**
   * Claims `port` for `pid`.
   *
   * `port === 0` assigns the first free port ≥ {@link FIRST_AUTO_PORT}. A taken port throws
   * `EADDRINUSE`. More than {@link MAX_PORTS} claims throws `EADDRINUSE` as well: the table is full.
   */
  claim(pid: number, port: number, kind: PortKind): number {
    const assigned = port === 0 ? this.firstFree() : port;
    if (!Number.isInteger(assigned) || assigned < 0 || assigned > 65535) {
      throw systemError('EINVAL', 'listen', String(port));
    }
    const existing = this.byPort.get(assigned);
    if (existing) throw systemError('EADDRINUSE', 'listen', `:::${assigned}`);
    if (this.byPort.size >= MAX_PORTS) throw systemError('EADDRINUSE', 'listen', `:::${assigned}`);
    this.byPort.set(assigned, { pid, kind });
    const url = this.urlFor(assigned);
    this.emit('server-ready', { port: assigned, pid, url, kind } satisfies ServerReadyEvent);
    return assigned;
  }

  /** Drops one claim. Unknown ports are ignored (a double close must not throw). */
  release(pid: number, port: number): void {
    const row = this.byPort.get(port);
    if (!row || row.pid !== pid) return;
    this.byPort.delete(port);
    this.emit('server-close', { port, pid });
  }

  /** Drops every port owned by `pid` (process exit, 11 §7). */
  releaseAll(pid: number): void {
    for (const [port, row] of [...this.byPort]) {
      if (row.pid === pid) this.release(pid, port);
    }
  }

  /** The process that owns `port`, or `undefined`. */
  owner(port: number): number | undefined {
    return this.byPort.get(port)?.pid;
  }

  /** Every current claim, in ascending port order. */
  list(): PortRecord[] {
    return [...this.byPort.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([port, row]) => ({ port, pid: row.pid, kind: row.kind, url: this.urlFor(port) }));
  }

  private firstFree(): number {
    for (let port = FIRST_AUTO_PORT; port <= 65535; port++) {
      if (!this.byPort.has(port)) return port;
    }
    throw systemError('EADDRINUSE', 'listen', ':::0');
  }
}
