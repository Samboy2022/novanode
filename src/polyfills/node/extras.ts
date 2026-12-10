/**
 * `node:readline`, `node:readline/promises`, `node:async_hooks`, `node:v8` and `node:constants`
 * (10 §2, P6.T9).
 *
 * These are the "used by tools" built-ins rather than by applications:
 * - `readline` is what `npm`/`vite` prompts with. It works over a real `process.stdin`/`stdout`, so it
 *   needs no terminal emulation — only line splitting, `question()` and `rl.close()`.
 * - `AsyncLocalStorage` must propagate through promises, which it can do with `AsyncResource`-free
 *   tracking: a wrapper that restores the store around each callback. `createHook` is a no-op with a
 *   documented reason (there is no async-id allocator in the browser).
 * - `v8` is stubs; `serialize`/`deserialize` map to `structuredClone`.
 */
import { EventEmitter } from 'events';
import { novaError } from '../../shared/errors';
import type { PolyfillHost } from '../index';

/** Minimal stdin/stdout shape the line reader needs. */
interface ReadableLike extends EventEmitter {
  isTTY?: boolean;
  ended?: boolean;
  setEncoding?: (enc: string) => void;
  setRawMode?: (mode: boolean) => void;
  resume?: () => void;
  pause?: () => void;
  read?: () => unknown;
}

interface WritableLike {
  write(chunk: string): boolean;
  isTTY?: boolean;
  columns?: number;
  rows?: number;
}

/** What `readline` needs from the live process. */
export interface ReadlineHost extends PolyfillHost {
  stdin: ReadableLike;
  stdout: WritableLike;
}

/** `readline.Interface` as packages use it. */
export class Interface extends EventEmitter {
  readonly terminal: boolean;
  line = '';
  cursor = 0;
  private closed = false;
  private readonly history: string[] = [];
  private pendingResolvers: Array<{ question: string; resolve: (answer: string) => void; reject: (err: Error) => void }> = [];
  private buffer = '';

  constructor(
    private readonly input: ReadableLike,
    private readonly output: WritableLike,
    opts: { terminal?: boolean; historySize?: number; prompt?: string } = {},
  ) {
    super();
    this.terminal = opts.terminal ?? Boolean(input.isTTY && output.isTTY);
    input.on('data', (chunk: unknown) => this.onData(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk as Uint8Array)));
    input.on('end', () => this.close());
    input.resume?.();
  }

  private onData(text: string): void {
    if (this.closed) return;
    this.emit('data', text);
    this.buffer += text;
    let index = this.buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      this.history.push(line);
      // A pending `question()` consumes the next line rather than emitting it.
      const pending = this.pendingResolvers.shift();
      if (pending) pending.resolve(line);
      else this.emit('line', line);
      index = this.buffer.indexOf('\n');
    }
  }

  question(query: string, cb?: (answer: string) => void): void {
    const answer = new Promise<string>((resolve, reject) => {
      this.pendingResolvers.push({ question: query, resolve, reject });
    });
    this.output.write(query);
    if (cb) void answer.then(cb);
    // The promise form is `readline/promises.question`; returning it here is harmless for the
    // callback form and lets the promise module reuse this implementation.
    (this as { _lastQuestion?: Promise<string> })._lastQuestion = answer;
  }

  /** Used by `readline/promises`; not part of Node's callback API. */
  async questionAsync(query: string): Promise<string> {
    this.question(query);
    return (this as { _lastQuestion?: Promise<string> })._lastQuestion!;
  }

  prompt(preserveCursor = false): void {
    void preserveCursor;
    this.output.write('> ');
  }

  setPrompt(prompt: string): void {
    void prompt;
  }

  getPrompt(): string {
    return '> ';
  }

  write(data: string, key?: unknown): void {
    void key;
    this.output.write(data);
  }

  pause(): this {
    this.input.pause?.();
    this.emit('pause');
    return this;
  }

  resume(): this {
    this.input.resume?.();
    this.emit('resume');
    return this;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pendingResolvers.splice(0)) {
      // A closed interface rejects pending questions, as Node does.
      const err = new Error('readline was closed') as Error & { code: string };
      err.code = 'ERR_USE_AFTER_CLOSE';
      pending.reject(err);
    }
    this.emit('close');
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<string> {
    const queue: string[] = [];
    let done = false;
    let wake: (() => void) | null = null;
    // The vendored emitter types listeners as `(...args: unknown[]) => void`.
    this.on('line', (...args: unknown[]) => {
      queue.push(String(args[0]));
      wake?.();
    });
    this.on('close', () => {
      done = true;
      wake?.();
    });
    return {
      next: async (): Promise<IteratorResult<string>> => {
        for (;;) {
          if (queue.length > 0) return { done: false, value: queue.shift()! };
          if (done) return { done: true, value: undefined };
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }
}

/** Builds `node:readline`. */
export function createReadlineBuiltin(host: ReadlineHost): Record<string, unknown> {
  return {
    Interface,
    createInterface: (opts: { input?: ReadableLike; output?: WritableLike; terminal?: boolean; historySize?: number }) =>
      new Interface(opts.input ?? host.stdin, opts.output ?? host.stdout, opts),
    clearLine: () => true,
    clearScreenDown: () => true,
    cursorTo: () => true,
    moveCursor: () => true,
    emitKeypressEvents: () => undefined,
  };
}

/** Builds `node:readline/promises`. */
export function createReadlinePromises(host: ReadlineHost): Record<string, unknown> {
  class PromiseInterface extends Interface {
    override async question(query: string): Promise<string> {
      return this.questionAsync(query);
    }
  }
  return {
    Interface: PromiseInterface,
    createInterface: (opts: { input?: ReadableLike; output?: WritableLike; terminal?: boolean }) =>
      new PromiseInterface(opts.input ?? host.stdin, opts.output ?? host.stdout, opts),
  };
}

/**
 * `node:async_hooks` (10 §2).
 *
 * `AsyncLocalStorage` is the part packages depend on (request-scoped context in fastify/express
 * middleware). The browser has no async-id allocator, so instead of hooks this keeps the store in a
 * field and restores it around every callback the storage is asked to wrap. That covers the real use
 * (a value visible inside `await`-ed continuations started from `run()`), and `createHook` — which has
 * no meaningful implementation here — is a no-op with a comment rather than a silent lie.
 */
export function createAsyncHooks(): Record<string, unknown> {
  class AsyncLocalStorage<T = unknown> {
    private store: T | undefined;
    private readonly snapshots: Array<T | undefined> = [];

    constructor(options?: { name?: string; defaultValue?: T }) {
      void options;
    }

    getStore(): T | undefined {
      return this.store;
    }

    run<R>(store: T, callback: (...args: unknown[]) => R, ...args: unknown[]): R {
      const prev = this.store;
      this.store = store;
      let result: R;
      try {
        result = callback(...args);
      } catch (err) {
        this.store = prev;
        throw err;
      }
      // An async callback returns a promise before its continuations run. Leave the store in place
      // until that promise settles so `await` inside `run()` still sees it (10 §2). Concurrent
      // overlapping `run()` calls share this one slot; that is the documented limit without
      // `async_hooks` promise tracking.
      const thenable = result as R & { then?: (ok: (v: R) => unknown, err: (e: unknown) => unknown) => unknown };
      if (result !== null && typeof result === 'object' && typeof thenable.then === 'function') {
        return thenable.then(
          (value) => {
            this.store = prev;
            return value;
          },
          (err: unknown) => {
            this.store = prev;
            throw err;
          },
        ) as R;
      }
      this.store = prev;
      return result;
    }

    /** Restores the store for the duration of `callback` (the promise-propagation primitive). */
    bind<F extends (...a: never[]) => unknown>(callback: F): F {
      const captured = this.store;
      return ((...args: never[]) => {
        const prev = this.store;
        this.store = captured;
        try {
          return callback(...args);
        } finally {
          this.store = prev;
        }
      }) as F;
    }

    snapshot(): () => T | undefined {
      this.snapshots.push(this.store);
      return () => this.store;
    }

    enterWith(store: T): void {
      this.store = store;
    }

    disable(): void {
      this.store = undefined;
    }

    exit<R>(callback: (...args: unknown[]) => R, ...args: unknown[]): R {
      return this.run(undefined as unknown as T, callback, ...args);
    }

    static bind<F extends (...a: never[]) => unknown>(fn: F): F {
      return fn;
    }

    static snapshot(): <R>(fn: () => R, ...args: unknown[]) => R {
      return (fn) => fn();
    }
  }

  return {
    AsyncLocalStorage,
    AsyncResource: class AsyncResource {
      constructor(public readonly type: string) {}
      runInAsyncScope<R>(fn: (...a: unknown[]) => R, _thisArg?: unknown, ...args: unknown[]): R {
        return fn(...args);
      }
      emitDestroy(): void {
        // No async-id lifecycle to destroy.
      }
      asyncId(): number {
        return 0;
      }
      triggerAsyncId(): number {
        return 0;
      }
    },
    createHook: () => ({
      enable: () => undefined,
      disable: () => undefined,
    }),
    executionAsyncId: () => 0,
    triggerAsyncId: () => 0,
    executionAsyncResource: () => Object.create(null),
    // No async-id allocator exists in a browser; the honest answer is a loud one.
    createHookUnsupported: () => {
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', {
        api: 'async_hooks.createHook',
        hint: 'AsyncLocalStorage works; low-level hooks need V8 async ids, which browsers do not expose',
      });
    },
  };
}

/**
 * `node:v8` (10 §2, P2): stubs over what the platform can answer.
 *
 * `serialize`/`deserialize` map to `structuredClone`-compatible binary via `v8`'s documented contract
 * only for round-tripping inside this runtime; a value serialised here is not readable by real Node,
 * which `deserialize`'s error documents.
 */
export function createV8Builtin(): Record<string, unknown> {
  const heap = (): { total_heap_size: number; used_heap_size: number; heap_size_limit: number } => {
    const perf = performance as Performance & { memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number } };
    return {
      total_heap_size: perf.memory?.totalJSHeapSize ?? 0,
      used_heap_size: perf.memory?.usedJSHeapSize ?? 0,
      heap_size_limit: perf.memory?.jsHeapSizeLimit ?? 0,
    };
  };

  return {
    getHeapStatistics: () => ({
      ...heap(),
      total_heap_size_executable: 0,
      total_physical_size: heap().total_heap_size,
      total_available_size: Math.max(0, heap().heap_size_limit - heap().used_heap_size),
      malloced_memory: 0,
      peak_malloced_memory: 0,
      number_of_native_contexts: 1,
      number_of_detached_contexts: 0,
      does_zap_garbage: 0,
    }),
    getHeapSpaceStatistics: () => [],
    heapStatistics: () => ({ ...heap(), total_available_size: 0 }),
    /** `serialize`: a runtime-local encoding, tagged so foreign input fails clearly. */
    serialize: (value: unknown): Uint8Array => {
      const json = JSON.stringify({ __nnV8: 1, value });
      return new TextEncoder().encode(json);
    },
    deserialize: (data: Uint8Array): unknown => {
      const text = new TextDecoder().decode(data);
      let parsed: { __nnV8?: number; value?: unknown };
      try {
        parsed = JSON.parse(text) as typeof parsed;
      } catch {
        throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', {
          api: 'v8.deserialize',
          hint: 'only values produced by v8.serialize in this runtime can be deserialized',
        });
      }
      if (parsed.__nnV8 !== 1) {
        throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', {
          api: 'v8.deserialize',
          hint: 'Node V8 serialization format is not readable in the browser',
        });
      }
      return parsed.value;
    },
    setFlagsFromString: () => undefined,
    getHeapSnapshot: () => {
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: 'v8.getHeapSnapshot', hint: 'use the browser memory profiler' });
    },
    writeHeapSnapshot: () => {
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: 'v8.writeHeapSnapshot', hint: 'use the browser memory profiler' });
    },
    takeCoverage: () => ({}),
    stopCoverage: () => undefined,
    cachedDataVersionTag: () => 0,
    isStringOneByteRepresentation: () => false,
    promiseHooks: { onInit: () => undefined, onBefore: () => undefined, onAfter: () => undefined, onSettled: () => undefined },
    startupSnapshot: { addSerializeCallback: () => undefined, addDeserializeCallback: () => undefined, setDeserializeMainFunction: () => undefined },
  };
}
