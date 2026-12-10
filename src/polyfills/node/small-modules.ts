/**
 * Small vendored modules: `querystring`, `string_decoder`, `punycode`, `constants`,
 * `diagnostics_channel` (10 §2, S6.3 and P6.T9).
 *
 * Each wraps the vendored Node-era package so behaviour matches, adding only the Node 22 surface the
 * package itself does not expose (`querystring.escape/unescape`, `node:constants`).
 */
import * as punycodeVendor from 'punycode/';
import * as querystringVendor from 'querystring-es3';
import { StringDecoder } from 'string_decoder';

export { StringDecoder };

/** `node:querystring`. */
export function createQuerystringBuiltin(): Record<string, unknown> {
  const q = querystringVendor as unknown as Record<string, unknown>;
  return {
    parse: q.parse,
    stringify: q.stringify,
    decode: q.decode ?? q.unescape,
    encode: q.encode ?? q.escape,
    escape: q.escape,
    unescape: q.unescape,
  };
}

/** `node:punycode` (deprecated in Node 22 but still required by older packages). */
export function createPunycodeBuiltin(): Record<string, unknown> {
  const p = punycodeVendor as unknown as Record<string, unknown>;
  return {
    toASCII: p.toASCII,
    toUnicode: p.toUnicode,
    ucs2: p.ucs2,
    decode: p.decode,
    encode: p.encode,
    version: p.version,
  };
}

/** `node:constants` — the combined fs/os constants Node re-exports. */
export function createConstantsBuiltin(fsConstants: Record<string, unknown>, osConstants: Record<string, number>): Record<string, unknown> {
  return { ...osConstants, ...fsConstants };
}

/**
 * `node:diagnostics_channel` (10 §2, P1: used by undici/fastify).
 *
 * Node's implementation is a `Map<string|symbol, Set<handler>>` with subscribers, plus
 * `channel(name).publish/hasSubscribers` and `subscribe`. Fastify and undici only need pub/sub to
 * work; the tracing instrumentation behind it is the host's business.
 */
export function createDiagnosticsChannel(): Record<string, unknown> {
  const channels = new Map<string | symbol, Set<(message: unknown, name: string | symbol) => void>>();

  class Channel {
    readonly name: string | symbol;
    readonly _subscribers?: Set<(message: unknown, name: string | symbol) => void>;

    constructor(name: string | symbol) {
      this.name = name;
      const existing = channels.get(name);
      if (existing) this._subscribers = existing;
    }

    get hasSubscribers(): boolean {
      return (channels.get(this.name)?.size ?? 0) > 0;
    }

    publish(message: unknown): void {
      for (const handler of channels.get(this.name) ?? []) {
        try {
          handler(message, this.name);
        } catch {
          // A throwing subscriber must not break the publisher (Node swallows these too).
        }
      }
    }

    subscribe(handler: (message: unknown, name: string) => void): void {
      let set = channels.get(this.name);
      if (!set) channels.set(this.name, (set = new Set()));
      set.add(handler as (m: unknown, n: string | symbol) => void);
    }

    unsubscribe(handler: (message: unknown, name: string) => void): boolean {
      return channels.get(this.name)?.delete(handler as (m: unknown, n: string | symbol) => void) ?? false;
    }

    bindStore(): void {
      // AsyncLocalStorage-backed stores are not implemented; binding is a no-op in Node when absent.
    }

    unbindStore(): void {
      // as above
    }
  }

  const channelCache = new Map<string | symbol, Channel>();
  const channel = (name: string | symbol): Channel => {
    let ch = channelCache.get(name);
    if (!ch) channelCache.set(name, (ch = new Channel(name)));
    return ch;
  };

  return {
    channel,
    hasSubscribers: (name: string | symbol) => channel(name).hasSubscribers,
    subscribe: (name: string | symbol, handler: (message: unknown, n: string) => void) => channel(name).subscribe(handler),
    unsubscribe: (name: string | symbol, handler: (message: unknown, n: string) => void) => channel(name).unsubscribe(handler),
    tracingChannel: (name: string) => ({
      start: channel(`${name}:start` as string),
      end: channel(`${name}:end` as string),
      asyncStart: channel(`${name}:asyncStart` as string),
      asyncEnd: channel(`${name}:asyncEnd` as string),
      error: channel(`${name}:error` as string),
      subscribe(subscribers: Record<string, (message: unknown, n: string) => void>) {
        for (const [event, handler] of Object.entries(subscribers)) {
          if (typeof handler === 'function') channel(`${name}:${event}` as string).subscribe(handler);
        }
      },
      unsubscribe(subscribers: Record<string, (message: unknown, n: string) => void>) {
        for (const [event, handler] of Object.entries(subscribers)) {
          if (typeof handler === 'function') channel(`${name}:${event}` as string).unsubscribe(handler);
        }
      },
      hasSubscribers: () => channel(`${name}:start` as string).hasSubscribers,
    }),
    Channel,
  };
}

/**
 * `node:perf_hooks` (10 §2, P1).
 *
 * `performance` is the browser's own (which Node 22 also uses), so marks/measures and
 * `performance.now()` are already exact. `monitorEventLoopDelay` is an approximation: it samples
 * a `setInterval` and records how late each tick was, which is what the histogram means in practice.
 */
export function createPerfHooks(): Record<string, unknown> {
  interface Histogram {
    min: number;
    max: number;
    mean: number;
    stddev: number;
    exceeds: number;
    count: number;
    enable(): void;
    disable(): void;
    reset(): void;
    percentile(p: number): number;
    recompute(): void;
  }

  const monitorEventLoopDelay = (opts: { resolution?: number } = {}): Histogram => {
    const resolutionMs = Math.max(1, opts.resolution ?? 10);
    const samples: number[] = [];
    let timer: ReturnType<typeof setInterval> | null = null;
    let expected = 0;
    const histogram: Histogram = {
      min: 0,
      max: 0,
      mean: 0,
      stddev: 0,
      exceeds: 0,
      count: 0,
      enable() {
        if (timer) return;
        expected = performance.now() + resolutionMs;
        timer = setInterval(() => {
          const now = performance.now();
          samples.push(Math.max(0, now - expected));
          expected = now + resolutionMs;
          if (samples.length > 10_000) samples.shift();
          histogram.recompute();
        }, resolutionMs);
        // Monitoring must never keep the process alive by itself.
        (timer as unknown as { unref?: () => void }).unref?.();
      },
      disable() {
        if (timer) clearInterval(timer);
        timer = null;
      },
      reset() {
        samples.length = 0;
        histogram.recompute();
      },
      percentile(p: number) {
        if (samples.length === 0) return 0;
        const sorted = [...samples].sort((a, b) => a - b);
        const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
        return sorted[idx]! * 1e6; // nanoseconds, as Node reports
      },
      recompute() {
        histogram.count = samples.length;
        if (samples.length === 0) {
          histogram.min = 0;
          histogram.max = 0;
          histogram.mean = 0;
          histogram.stddev = 0;
          return;
        }
        const total = samples.reduce((a, b) => a + b, 0);
        const mean = total / samples.length;
        const variance = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length;
        histogram.min = Math.min(...samples) * 1e6;
        histogram.max = Math.max(...samples) * 1e6;
        histogram.mean = mean * 1e6;
        histogram.stddev = Math.sqrt(variance) * 1e6;
        histogram.exceeds = samples.filter((s) => s > 2 * resolutionMs).length;
      },
    };
    return histogram;
  };

  class PerformanceObserver {
    static supportedEntryTypes: string[] = ['mark', 'measure'];
    constructor(private readonly callback: (list: unknown, observer: unknown) => void, _opts?: unknown) {
      void this.callback;
    }
    observe(): void {
      // Entry delivery is driven by `performance.measure`; the browser's own observer is not wired.
    }
    disconnect(): void {
      // as above
    }
    takeRecords(): unknown[] {
      return [];
    }
  }

  return {
    performance: globalThis.performance,
    PerformanceObserver,
    PerformanceObserverEntryList: class {},
    PerformanceEntry: class {},
    PerformanceMark: class {},
    PerformanceMeasure: class {},
    monitorEventLoopDelay,
    createHistogram: () => monitorEventLoopDelay(),
    constants: { NODE_PERFORMANCE_GC_MINOR: 1, NODE_PERFORMANCE_GC_MAJOR: 4 },
    timerify: (fn: (...a: unknown[]) => unknown) => fn,
  };
}
