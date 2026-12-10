/**
 * Builtin registry for `require('node:x')` (10 §1, P6.T1.1).
 *
 * The registry itself lives in `src/engine/builtins.ts` ({@link BuiltinRegistry}) because the script
 * engine needs it during linking. This module is the **Phase 6 registration point**: it maps every
 * builtin whose polyfill has landed to a lazy factory, and it is the one place that decides what a
 * process can `require`.
 *
 * Rules (10 §1):
 * - Lazy: a factory runs on first `require` only. P0 modules are pre-warmed by
 *   {@link prewarmCorePolyfills} during pool warm-up.
 * - `node:x` and `x` resolve to the same instance — {@link BuiltinRegistry.load} strips the prefix.
 * - Anything a process asks for that is **not** registered throws `ERR_NOT_SUPPORTED` from the
 *   registry, so an unimplemented builtin is loud, never a silent `{}` (CLAUDE.md golden rule 6).
 */
import type { BuiltinRegistry } from '../engine/builtins';
import { createBufferBuiltin, type BufferCtor } from './node/buffer';
import { createConsoleBuiltin, type ConsoleHost } from './node/console';
import { createEventsBuiltin } from './node/events';
import { installNodeGlobals } from './node/globals';
import { createProcessBuiltin, type ProcessHost } from './node/process';
import { createTimersBuiltin, type TimersHost } from './node/timers';
import { createUtilBuiltin, type UtilHost } from './node/util';

/** Everything the Phase 6 polyfills need from the running process. */
export interface PolyfillHost {
  /** The worker's `process` object (already carrying pid/cwd/env/argv/stdio). */
  process: ProcessHost & Record<string, unknown>;
  /** Current working directory of the process. */
  cwd(): string;
  /** The worker global scope (`setTimeout`, `MessageChannel`, `performance`, …). */
  scope: Record<string, unknown>;
  /** `Buffer` constructor; set by {@link registerNodePolyfills} from the vendored `buffer` v6. */
  buffer?: BufferCtor;
  /** The builtin registry, for `process.getBuiltinModule`. */
  registry: BuiltinRegistry;
  /** Logger for diagnostics (`logger.child('polyfill')`). */
  logger?: { debug(msg: string, meta?: Record<string, unknown>): void; warn(msg: string, meta?: Record<string, unknown>): void };
}

/** Names pre-instantiated during worker warm-up so the first `require` costs nothing (10 §1). */
export const PREWARM_NAMES = ['process', 'buffer', 'events', 'timers', 'util'] as const;

/**
 * Registers every implemented builtin on `registry` and returns it (chainable).
 *
 * Phase 6 registers `buffer`, `events`, `timers`, `timers/promises`, `util`, `console` and the
 * extended `process` surface here. Modules that are valid in Node but have no polyfill yet are
 * deliberately absent: the registry's `ERR_NOT_SUPPORTED` is the correct answer for those until
 * their story lands (S6.2 `fs`, S6.3 `path`/`url`/…, S6.4 `stream`, S6.5 `crypto`/`zlib`).
 */
export function registerNodePolyfills(registry: BuiltinRegistry, host: PolyfillHost): BuiltinRegistry {
  const buffer = createBufferBuiltin();
  const events = createEventsBuiltin();
  const timers = createTimersBuiltin(host as TimersHost);

  // The real `Buffer` replaces the boot placeholder on the global scope (10 §8): guest code uses
  // the bare global far more often than `require('node:buffer')`, and both must be one class.
  host.scope.Buffer = buffer.Buffer;
  host.buffer = buffer.Buffer;
  // Node 22 globals + hide the browser-only ones (10 §8, S6.1 AC5).
  installNodeGlobals(host.scope);

  registry
    .register('buffer', () => buffer)
    .register('events', () => events)
    .register('timers', () => timers)
    .register('timers/promises', () => createTimersPromises(timers))
    .register('util', () => createUtilBuiltin(host as UtilHost))
    .register('console', () => createConsoleBuiltin(host as ConsoleHost))
    .register('process', () => createProcessBuiltin(host));

  // P0 modules are global state, not just modules: `process`, `console` and `Buffer` must be the
  // real implementations *before* any guest code runs, whether or not it requires them (10 §1
  // rule 1). Instantiating them here upgrades the boot placeholders installed by
  // `setupWorkerGlobals`. `console` is loaded explicitly because it is a global but not in the P0
  // module list of 10 §1.
  for (const name of [...PREWARM_NAMES, 'console']) {
    try {
      registry.load(name);
    } catch (err) {
      host.logger?.warn(`polyfill warm-up failed for ${name}`, { module: name, error: String(err) });
    }
  }

  return registry;
}

/** `timers/promises`: the promise wrappers over the same `Timeout` objects (10 §2). */
function createTimersPromises(timers: ReturnType<typeof createTimersBuiltin>): Record<string, unknown> {
  return {
    setTimeout: (ms?: number, value?: unknown, opts?: { signal?: AbortSignal }) =>
      new Promise((resolve, reject) => {
        if (opts?.signal?.aborted) {
          reject(abortError());
          return;
        }
        const t = timers.setTimeout(() => resolve(value), ms);
        opts?.signal?.addEventListener('abort', () => {
          timers.clearTimeout(t);
          reject(abortError());
        });
      }),
    setImmediate: (value?: unknown) => new Promise((resolve) => timers.setImmediate(() => resolve(value))),
    setInterval: async function* (ms?: number, value?: unknown) {
      for (;;) {
        await new Promise((resolve) => timers.setTimeout(resolve, ms));
        yield value;
      }
    },
    scheduler: {
      wait: (ms: number) => new Promise((resolve) => timers.setTimeout(resolve, ms)),
      yield: () => new Promise((resolve) => timers.setImmediate(resolve)),
    },
  };
}

function abortError(): Error {
  const err = new Error('The operation was aborted');
  (err as Error & { name: string; code: string }).name = 'AbortError';
  (err as Error & { name: string; code: string }).code = 'ABORT_ERR';
  return err;
}

/**
 * Instantiates the P0 modules during warm-up so the first guest `require` does not pay for module
 * setup (10 §1 rule 1, 08 §2). Failure of any single module must not break boot: a broken polyfill
 * is a loud error at `require` time, not a dead worker.
 */
export function prewarmCorePolyfills(registry: BuiltinRegistry, host: PolyfillHost, log?: PolyfillHost['logger']): void {
  for (const name of PREWARM_NAMES) {
    try {
      registry.load(name);
    } catch {
      log?.warn(`polyfill warm-up failed for ${name}`, { module: name });
    }
    void host;
  }
}
