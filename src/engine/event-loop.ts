/**
 * `EventLoopTracker` (09 §6, FR-5.7, S5.6): counts ref'd handles so a process exits exactly when
 * Node would — no ref'd timers, servers, sockets, watchers, stdin listeners, child processes or
 * pending kernel calls. Pending promises do not keep the loop alive.
 *
 * The idle check runs in a fresh macrotask (native `setTimeout(0)`) after a ref is released or a
 * tracked callback ran, so the microtask queue has drained first.
 */

/** Timer callback errors and other uncaught errors go here. */
export type UncaughtHandler = (err: unknown) => void;

/** Native timer functions captured before guest globals are installed. */
export interface NativeTimers {
  setTimeout: (fn: () => void, ms?: number) => unknown;
  clearTimeout: (id: unknown) => void;
}

/** Options for {@link EventLoopTracker}. */
export interface EventLoopTrackerOptions {
  timers: NativeTimers;
  /** Called when the loop is idle (no refs after a macrotask). */
  onIdle: () => void;
  /** Called with errors thrown by tracked callbacks. */
  onUncaught: UncaughtHandler;
}

/** A ref-counted handle (`unref()`/`ref()` like Node's handles). */
export class LoopHandle {
  private refed = true;
  private active = true;

  constructor(private readonly tracker: EventLoopTracker) {
    tracker.retain();
  }

  /** Keeps the process alive while active. */
  ref(): this {
    if (this.active && !this.refed) {
      this.refed = true;
      this.tracker.retain();
    }
    return this;
  }

  /** Lets the process exit even though the handle is active. */
  unref(): this {
    if (this.active && this.refed) {
      this.refed = false;
      this.tracker.release();
    }
    return this;
  }

  hasRef(): boolean {
    return this.active && this.refed;
  }

  /** Marks the handle finished (releases its ref). */
  close(): void {
    if (!this.active) return;
    if (this.refed) this.tracker.release();
    this.active = false;
  }

  /** @internal Re-activates a closed handle (`timeout.refresh()` after it fired). */
  reopen(): void {
    if (this.active) return;
    this.active = true;
    if (this.refed) this.tracker.retain();
  }

  get isActive(): boolean {
    return this.active;
  }
}

let nextTimerId = 1;

/** Node's `Timeout` object returned by `setTimeout` / `setInterval` (`ref`, `unref`, `refresh`). */
export class Timeout {
  readonly id = nextTimerId++;
  private nativeId: unknown = null;
  private readonly handle: LoopHandle;

  constructor(
    private readonly tracker: EventLoopTracker,
    /** Same name as Node's, so V8 frames read `at Timeout.fn [as _onTimeout]`. */
    private readonly _onTimeout: (...args: unknown[]) => void,
    private readonly delay: number,
    private readonly args: unknown[],
    private readonly repeat: boolean,
  ) {
    this.handle = new LoopHandle(tracker);
    this.schedule();
  }

  private schedule(): void {
    this.nativeId = this.tracker.timers.setTimeout(() => this.fire(), this.delay);
  }

  private fire(): void {
    if (!this.handle.isActive) return;
    if (this.repeat) this.schedule();
    else this.handle.close();
    this.tracker.runCallback(() => this._onTimeout(...this.args));
  }

  ref(): this {
    this.handle.ref();
    return this;
  }

  unref(): this {
    this.handle.unref();
    return this;
  }

  hasRef(): boolean {
    return this.handle.hasRef();
  }

  /** Restarts the timer from now. */
  refresh(): this {
    this.tracker.timers.clearTimeout(this.nativeId);
    this.handle.reopen();
    this.schedule();
    return this;
  }

  /** Cancels the timer (`clearTimeout(t)`). */
  close(): this {
    this.tracker.timers.clearTimeout(this.nativeId);
    this.handle.close();
    this.tracker.forget(this);
    return this;
  }

  [Symbol.toPrimitive](): number {
    return this.id;
  }
}

/** `Immediate` object returned by `setImmediate`. */
export class Immediate {
  readonly handle: LoopHandle;
  constructor(
    tracker: EventLoopTracker,
    readonly callback: () => void,
  ) {
    this.handle = new LoopHandle(tracker);
  }
  ref(): this {
    this.handle.ref();
    return this;
  }
  unref(): this {
    this.handle.unref();
    return this;
  }
  hasRef(): boolean {
    return this.handle.hasRef();
  }
}

/** Ref-counts the process's event loop (09 §6). */
export class EventLoopTracker {
  private refs = 0;
  private retains = 0;
  private checkPending = false;
  private stopped = false;
  private readonly byId = new Map<number, Timeout>();
  private readonly immediates: Immediate[] = [];
  private immediateScheduled = false;
  private immediateChannel: MessageChannel | null = null;
  readonly timers: NativeTimers;

  constructor(private readonly opts: EventLoopTrackerOptions) {
    this.timers = opts.timers;
  }

  /** Number of ref'd handles keeping the loop alive. */
  get refCount(): number {
    return this.refs;
  }

  /** Increases on every new ref; lets callers see whether work was scheduled since a check. */
  get generation(): number {
    return this.retains;
  }

  /** @internal */
  retain(): void {
    this.refs++;
    this.retains++;
  }

  /** @internal */
  release(): void {
    this.refs = Math.max(0, this.refs - 1);
    if (this.refs === 0) this.scheduleCheck();
  }

  /** Creates a generic ref'd handle (servers, sockets, watchers, child processes, stdin…). */
  handle(): LoopHandle {
    return new LoopHandle(this);
  }

  /** Keeps the loop alive until `promise` settles (pending kernel calls, `fetch`). */
  track<T>(promise: Promise<T>): Promise<T> {
    const h = this.handle();
    promise.then(
      () => h.close(),
      () => h.close(),
    );
    return promise;
  }

  /** Stops all timers and idle checks (process exited). */
  stop(): void {
    this.stopped = true;
    for (const t of this.byId.values()) t.close();
    this.byId.clear();
    this.immediates.length = 0;
    this.immediateChannel?.port1.close();
  }

  /** Runs a guest callback, routing a throw to `onUncaught`, then schedules an idle check. */
  runCallback(fn: () => void): void {
    if (this.stopped) return;
    try {
      fn();
    } catch (err) {
      this.opts.onUncaught(err);
    }
    if (this.refs === 0) this.scheduleCheck();
  }

  /** Requests an idle check in a later macrotask. */
  scheduleCheck(): void {
    if (this.checkPending || this.stopped) return;
    this.checkPending = true;
    this.timers.setTimeout(() => {
      this.checkPending = false;
      if (!this.stopped && this.refs === 0) this.opts.onIdle();
    }, 0);
  }

  /** @internal */
  forget(t: Timeout): void {
    this.byId.delete(t.id);
  }

  setTimeout(fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]): Timeout {
    return this.addTimer(fn, ms, args, false);
  }

  setInterval(fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]): Timeout {
    return this.addTimer(fn, ms, args, true);
  }

  private addTimer(fn: (...a: unknown[]) => void, ms: number | undefined, args: unknown[], repeat: boolean): Timeout {
    if (typeof fn !== 'function') {
      const err = new TypeError(`The "callback" argument must be of type function. Received ${fn === undefined ? 'undefined' : typeof fn}`) as TypeError & { code: string };
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    const delay = Number(ms);
    const t = new Timeout(this, fn, Number.isFinite(delay) && delay >= 1 ? Math.min(delay, 2_147_483_647) : 1, args, repeat);
    this.byId.set(t.id, t);
    return t;
  }

  /** `clearTimeout` / `clearInterval`: accepts the `Timeout` or its numeric id. */
  clearTimer(t: unknown): void {
    if (t instanceof Timeout) t.close();
    else if (typeof t === 'number' || typeof t === 'string') this.byId.get(Number(t))?.close();
  }

  setImmediate(fn: (...a: unknown[]) => void, ...args: unknown[]): Immediate {
    const imm = new Immediate(this, () => fn(...args));
    this.immediates.push(imm);
    this.kickImmediates();
    return imm;
  }

  clearImmediate(imm: unknown): void {
    if (!(imm instanceof Immediate)) return;
    const i = this.immediates.indexOf(imm);
    if (i !== -1) this.immediates.splice(i, 1);
    imm.handle.close();
  }

  private kickImmediates(): void {
    if (this.immediateScheduled) return;
    this.immediateScheduled = true;
    if (typeof MessageChannel !== 'undefined') {
      if (!this.immediateChannel) {
        this.immediateChannel = new MessageChannel();
        this.immediateChannel.port1.onmessage = () => this.drainImmediates();
        (this.immediateChannel.port1 as unknown as { unref?: () => void }).unref?.();
      }
      this.immediateChannel.port2.postMessage(0);
    } else {
      this.timers.setTimeout(() => this.drainImmediates(), 0);
    }
  }

  private drainImmediates(): void {
    this.immediateScheduled = false;
    const batch = this.immediates.splice(0);
    for (const imm of batch) {
      if (!imm.handle.isActive) continue;
      imm.handle.close();
      this.runCallback(imm.callback);
    }
    if (this.immediates.length > 0) this.kickImmediates();
  }

  /** Installs Node-style timer globals on `scope` (09 §6, 10 §8). */
  install(scope: Record<string, unknown>): void {
    scope.setTimeout = this.setTimeout.bind(this);
    scope.setInterval = this.setInterval.bind(this);
    scope.setImmediate = this.setImmediate.bind(this);
    scope.clearTimeout = this.clearTimer.bind(this);
    scope.clearInterval = this.clearTimer.bind(this);
    scope.clearImmediate = this.clearImmediate.bind(this);
  }
}
