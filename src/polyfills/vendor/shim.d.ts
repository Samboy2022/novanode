/**
 * Ambient declarations for the vendored MIT/BSD sources (10 §1 rule 3, P6.T1.2).
 *
 * The vendored packages are consumed as installed, unmodified, at the exact versions pinned in
 * `docs/LICENSES-THIRD-PARTY.md`. Packages that ship their own typings (`buffer`, `base64-js`,
 * `ieee754`, `node-inspect-extracted`) are **not** redeclared here. The rest are declared with the
 * narrow surface the polyfills use; keep these honest, they are the type contract for
 * `src/polyfills/node/*`.
 */

declare module 'events' {
  type Listener = (...args: unknown[]) => void;
  class EventEmitter {
    constructor(opts?: { captureRejections?: boolean });
    on(event: string | symbol, fn: Listener): this;
    addListener(event: string | symbol, fn: Listener): this;
    once(event: string | symbol, fn: Listener): this;
    off(event: string | symbol, fn: Listener): this;
    removeListener(event: string | symbol, fn: Listener): this;
    removeAllListeners(event?: string | symbol): this;
    emit(event: string | symbol, ...args: unknown[]): boolean;
    listeners(event: string | symbol): Listener[];
    rawListeners(event: string | symbol): Listener[];
    listenerCount(event: string | symbol, listener?: Listener): number;
    prependListener(event: string | symbol, fn: Listener): this;
    prependOnceListener(event: string | symbol, fn: Listener): this;
    eventNames(): Array<string | symbol>;
    setMaxListeners(n: number): this;
    getMaxListeners(): number;
    static EventEmitter: typeof EventEmitter;
    static once(emitter: EventEmitter, name: string | symbol): Promise<unknown[]>;
    static on(emitter: EventEmitter, name: string | symbol, opts?: { signal?: AbortSignal }): AsyncIterableIterator<unknown[]>;
    static getEventListeners(emitter: EventEmitter, name: string | symbol): Listener[];
    static listenerCount(emitter: EventEmitter, name: string | symbol): number;
    static defaultMaxListeners: number;
    static captureRejectionSymbol: symbol;
    static errorMonitor: symbol;
  }
  /**
   * The vendored module is CommonJS (`module.exports = EventEmitter`), so the namespace's `default`
   * is the constructor itself. Consumers read it as `namespace.default ?? namespace`.
   */
  export { EventEmitter, once, on, getEventListeners, listenerCount, getMaxListeners, setMaxListeners, addAbortListener };
  function once(emitter: EventEmitter, name: string | symbol): Promise<unknown[]>;
  function on(emitter: EventEmitter, name: string | symbol, opts?: { signal?: AbortSignal }): AsyncIterableIterator<unknown[]>;
  function getEventListeners(emitter: EventEmitter, name: string | symbol): Listener[];
  function listenerCount(emitter: EventEmitter, name: string | symbol): number;
  function getMaxListeners(emitter: EventEmitter | Listener): number;
  function setMaxListeners(n: number, ...targets: Array<EventEmitter | Listener>): void;
  function addAbortListener(signal: AbortSignal, listener: Listener): { [Symbol.dispose](): void };
  export const captureRejectionSymbol: symbol;
  export const errorMonitor: symbol;
  export let defaultMaxListeners: number;
}

declare module 'string_decoder' {
  class StringDecoder {
    constructor(encoding?: string);
    write(buffer: Uint8Array): string;
    end(buffer?: Uint8Array): string;
    readonly encoding: string;
    lastNeed: number;
    lastTotal: number;
    lastChar: Uint8Array;
  }
  export { StringDecoder };
}

declare module 'querystring-es3' {
  interface ParsedUrlQuery {
    [key: string]: string | string[];
  }
  export function parse(str: string, sep?: string, eq?: string, options?: { maxKeys?: number }): ParsedUrlQuery;
  export function stringify(obj: Record<string, unknown>, sep?: string, eq?: string, options?: { encodeURIComponent?: (s: string) => string }): string;
  export function decode(str: string, decodeURIComponent?: (s: string) => string): string;
  export function encode(str: string, encodeURIComponent?: (s: string) => string): string;
  export const unescape: (s: string) => string;
  export const escape: (s: string) => string;
}

/**
 * The vendored `punycode` package, imported through its **subpath** (`punycode/`).
 *
 * The bare specifier resolves to Node's own deprecated builtin when the polyfills are unit-tested in
 * Node, which both warns and would test the wrong implementation; the subpath always means the
 * vendored package (10 §1 rule 3).
 */
declare module 'punycode/' {
  export function toASCII(domain: string): string;
  export function toUnicode(domain: string): string;
  export const ucs2: { decode(s: string): number[]; encode(cp: number[]): string };
  export function decode(s: string): number[];
  export function encode(cp: number[]): string;
  export const version: string;
}

declare module 'readable-stream' {
  import type { EventEmitter } from 'events';
  /** The `readable-stream` v4 surface the stream polyfills wrap (10 §2). */
  export class Stream extends EventEmitter {
    pipe<T>(dest: T): T;
  }
  export class Readable extends Stream {
    constructor(opts?: Record<string, unknown>);
    read(size?: number): unknown;
    push(chunk: unknown, encoding?: string): boolean;
    unshift(chunk: unknown): void;
    pipe<T>(dest: T, opts?: { end?: boolean }): T;
    resume(): this;
    pause(): this;
    isPaused(): boolean;
    setEncoding(enc: string): this;
    destroy(err?: Error): this;
    static from(iterable: unknown, opts?: Record<string, unknown>): Readable;
    static ReadableState: unknown;
  }
  export class Writable extends Stream {
    constructor(opts?: Record<string, unknown>);
    write(chunk: unknown, encoding?: string, cb?: (err?: Error | null) => void): boolean;
    end(chunk?: unknown, encoding?: string, cb?: () => void): this;
    cork(): void;
    uncork(): void;
    destroy(err?: Error): this;
    static WritableState: unknown;
  }
  export class Duplex extends Readable {
    write(chunk: unknown, encoding?: string, cb?: (err?: Error | null) => void): boolean;
    end(chunk?: unknown, encoding?: string, cb?: () => void): this;
  }
  export class Transform extends Duplex {
    _transform(chunk: unknown, encoding: string, cb: (err?: Error | null, data?: unknown) => void): void;
  }
  export class PassThrough extends Transform {}
  export function pipeline(...args: unknown[]): unknown;
  export const finished: (...args: unknown[]) => unknown;
  export const promises: Record<string, unknown>;
  export const isDisturbed: (s: unknown) => boolean;
  export const isReadable: (s: unknown) => boolean;
  export const isWritable: (s: unknown) => boolean;
  export const isErrored: (s: unknown) => boolean;
  export const addAbortSignal: (signal: AbortSignal, stream: unknown) => unknown;
}
