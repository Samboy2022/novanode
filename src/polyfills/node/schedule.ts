/**
 * Macrotask scheduling for the polyfills (10 §4, §2).
 *
 * Node's callback APIs **never** call back synchronously, and every async form in this directory keeps
 * that promise by delivering on a macrotask. `setImmediate` is a Node global that the runtime installs
 * on the worker scope (`worker-stdio.ts`), but it is not a TypeScript lib global and it is not present
 * when these modules are unit-tested in Node before `setupGlobals` runs — so it is reached through the
 * global object with a `setTimeout(…, 0)` fallback.
 */

/** The guest-visible `setImmediate`, falling back to `setTimeout(…, 0)`. */
export function later(fn: () => void): void {
  const g = globalThis as { setImmediate?: (f: () => void) => unknown };
  if (typeof g.setImmediate === 'function') {
    g.setImmediate(fn);
    return;
  }
  setTimeout(fn, 0);
}

/**
 * Schedules `fn` on a macrotask and routes its outcome to a Node-style callback.
 *
 * This is the single place the "never call back synchronously" rule is implemented, so a mistake here
 * cannot leak into one API but not another.
 */
export function deliver<T>(cb: (err: Error | null, value?: T) => void, fn: () => T): void {
  later(() => {
    try {
      cb(null, fn());
    } catch (err) {
      cb(err as Error);
    }
  });
}
