/**
 * `node:timers` (10 §2, S6.1).
 *
 * The timers themselves are not reimplemented: {@link EventLoopTracker} already installs Node-shaped
 * `setTimeout`/`setInterval`/`setImmediate` on the worker global scope, returning `Timeout` /
 * `Immediate` objects with `ref`, `unref`, `hasRef`, `refresh` and `[Symbol.toPrimitive]` (09 §6).
 * Guest code reaching them through `require('node:timers')` must get **those** objects, not the
 * browser's numeric ids, or `unref()` would not affect process exit.
 *
 * Because the tracker installs its timers after the engine is constructed, every member here
 * resolves the current global at **call time** rather than capturing it.
 */
import type { PolyfillHost } from '../index';

/** What the timers polyfill needs: the worker scope carrying the tracker's timers. */
export type TimersHost = PolyfillHost;

/** The Node-shaped timer functions the tracker installs on the scope. */
interface ScopeTimers {
  setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => unknown;
  setInterval: (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => unknown;
  setImmediate: (fn: (...a: unknown[]) => void, ...args: unknown[]) => unknown;
  clearTimeout: (id: unknown) => void;
  clearInterval: (id: unknown) => void;
  clearImmediate: (id: unknown) => void;
}

/** `node:timers` export surface. */
export interface TimersBuiltin {
  setTimeout: ScopeTimers['setTimeout'];
  setInterval: ScopeTimers['setInterval'];
  setImmediate: ScopeTimers['setImmediate'];
  clearTimeout: ScopeTimers['clearTimeout'];
  clearInterval: ScopeTimers['clearInterval'];
  clearImmediate: ScopeTimers['clearImmediate'];
  promises: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Builds `node:timers`.
 *
 * Each call delegates to the tracker-installed global, so `timers.setTimeout(fn, 0).unref()` keeps
 * the same semantics as the guest's own `setTimeout`. If the tracker is not installed yet (a unit
 * test or a builtin loaded during boot), the plain browser timers are used, which is the honest
 * fallback rather than throwing.
 */
export function createTimersBuiltin(host: TimersHost): TimersBuiltin {
  const scope = host.scope as Partial<ScopeTimers>;
  const call = <K extends keyof ScopeTimers>(name: K, fallback: ScopeTimers[K]): ScopeTimers[K] =>
    (typeof scope[name] === 'function' ? scope[name] : fallback) as ScopeTimers[K];

  const setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    call('setTimeout', globalThis.setTimeout as ScopeTimers['setTimeout'])(fn, ms, ...args)) as ScopeTimers['setTimeout'];
  const setInterval = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    call('setInterval', globalThis.setInterval as ScopeTimers['setInterval'])(fn, ms, ...args)) as ScopeTimers['setInterval'];
  const setImmediate = ((fn: (...a: unknown[]) => void, ...args: unknown[]) =>
    call('setImmediate', ((f: (...a: unknown[]) => void, ...rest: unknown[]) =>
      globalThis.setTimeout(() => f(...rest), 0)) as ScopeTimers['setImmediate'])(fn, ...args)) as ScopeTimers['setImmediate'];

  const clearTimeout = (id: unknown): void => call('clearTimeout', globalThis.clearTimeout as ScopeTimers['clearTimeout'])(id);
  const clearInterval = (id: unknown): void => call('clearInterval', globalThis.clearInterval as ScopeTimers['clearInterval'])(id);
  const clearImmediate = (id: unknown): void =>
    call('clearImmediate', globalThis.clearTimeout as ScopeTimers['clearImmediate'])(id);

  return {
    setTimeout,
    setInterval,
    setImmediate,
    clearTimeout,
    clearInterval,
    clearImmediate,
    // `timers.promises` is the same module as `timers/promises`; wired by the registry to avoid a cycle.
    promises: {} as Record<string, unknown>,
  };
}
