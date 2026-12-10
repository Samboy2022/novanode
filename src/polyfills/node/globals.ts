/**
 * Node 22 globals installed in every process (10 §8, S6.1 AC5).
 *
 * Two different things are needed, and confusing them is the usual source of "this package thinks
 * it is in a browser" bugs:
 *
 * 1. **Node globals that must exist**: `global`, `process`, `Buffer`, `setImmediate`/`clearImmediate`,
 *    `queueMicrotask`, `structuredClone`, `fetch`, `navigator`, plus the web-standard ones Node 22
 *    also has (`URL`, `TextEncoder`, `AbortController`, `EventTarget`, `WebSocket`, `crypto`).
 * 2. **Browser globals that must not leak**: `window`, `document`, `location`, `importScripts`,
 *    `localStorage`, `sessionStorage`. Packages branch on `typeof window !== 'undefined'` to decide
 *    they are in a browser, so a leaked `window` silently sends them down the wrong path.
 *    `ScriptEngine` shadows the full set in the module wrapper (P5.T2.3); this module also clears the
 *    ones the runtime itself does not need, so `globalThis.window` (a direct global read, which the
 *    wrapper cannot intercept) is `undefined` too. `self`, `postMessage`, `onmessage`, `close`,
 *    `indexedDB` and `caches` stay because the kernel channel and the transform cache use them; the
 *    wrapper is what hides those from guest modules.
 */

/**
 * Browser-only globals removed from the guest-visible scope (10 §8).
 *
 * Deliberately **excluded**, because the runtime itself uses them: `self`, `postMessage`,
 * `onmessage`, `close` (the kernel's message channel and process teardown), `indexedDB` (the
 * transform cache) and `caches`. `ScriptEngine` shadows all of those in the module wrapper, which is
 * the guard 10 §8 actually specifies; this list only clears the ones nothing in the runtime needs.
 */
export const BROWSER_ONLY_GLOBALS = [
  'window',
  'document',
  'location',
  'importScripts',
  'localStorage',
  'sessionStorage',
] as const;

/** Node 22's minimal `navigator` (10 §8) — enough to stop browser-detection misfires. */
export interface NodeNavigator {
  hardwareConcurrency: number;
  language: string;
  languages: readonly string[];
  platform: string;
  userAgent: string;
}

/**
 * Builds the Node-shaped `navigator`.
 *
 * `hardwareConcurrency` is the one field that is real (it reports the machine's core count, as Node
 * does). The rest are fixed strings, because Node reports the values of a Linux x64 host and
 * `process.platform` says the same.
 */
export function createNodeNavigator(scope: Record<string, unknown>): NodeNavigator {
  const reported = (scope.navigator as { hardwareConcurrency?: number } | undefined)?.hardwareConcurrency;
  return {
    hardwareConcurrency: typeof reported === 'number' && reported > 0 ? reported : 4,
    language: 'en-US',
    languages: ['en-US', 'en'],
    platform: 'Linux x86_64',
    userAgent: 'Node.js/22',
  };
}

/**
 * Installs the 10 §8 globals and hides the browser-only ones.
 *
 * `scope` is the worker global. Removing a property here affects guest code only if the property is
 * configurable; where it is not (some engines make `location` non-configurable), the removal is
 * skipped and the `ScriptEngine` wrapper shadow remains the guard, which is why both exist.
 */
export function installNodeGlobals(scope: Record<string, unknown>): { missing: string[] } {
  // `global` is the Node alias for the global object; `globalThis` already is the scope and cannot
  // be reassigned, so only `global` is set.
  scope.global = scope;
  // `navigator` is a **read-only accessor on the WorkerGlobalScope prototype**: in strict mode
  // (every ESM) a plain `scope.navigator = …` throws, so it must be shadowed with an own property.
  try {
    Object.defineProperty(scope, 'navigator', {
      value: createNodeNavigator(scope),
      writable: true,
      configurable: true,
      enumerable: false,
    });
  } catch {
    // Engine refuses to shadow it; the real browser navigator stays, which is a diagnostics issue,
    // not a correctness one (`process.platform` is what packages actually check).
  }

  // `structuredClone` and `queueMicrotask` are native in every browser we target. If one is missing
  // that is worth a diagnostic, but it must not kill the worker, so it is reported to the caller.
  const missing = ['structuredClone', 'queueMicrotask'].filter((name) => typeof scope[name] !== 'function');

  for (const name of BROWSER_ONLY_GLOBALS) {
    try {
      Object.defineProperty(scope, name, { value: undefined, writable: true, configurable: true });
    } catch {
      // Non-configurable in this engine: the ScriptEngine wrapper still shadows it for guest modules.
    }
  }

  return { missing };
}
