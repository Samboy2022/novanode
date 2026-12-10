/**
 * `node:vm` (10 §2, P1).
 *
 * `vm.runInThisContext` and `vm.runInNewContext` evaluate guest code with `new Function`, which is
 * allowed here because this file is worker-side (CLAUDE.md golden rule 2 bans it on the main thread
 * only).
 *
 * **This is not a security boundary.** The evaluation shares the realm, so guest code can reach the
 * global object. 10 §2 says so explicitly, and `createContext` therefore returns a `Proxy` that
 * confines *property access*, not one that contains hostile code. Packages use `vm` to run config
 * files and templates, which is exactly what this supports.
 */
import { novaError } from '../../shared/errors';

/** `vm.runInThisContext` / `runInNewContext` / `Script` / `isContext`. */
export interface VmBuiltins {
  vm: Record<string, unknown>;
}

/**
 * Builds `node:vm`.
 *
 * Contexts are tracked in a `WeakSet` so `vm.isContext(obj)` answers for the proxies this module
 * created and `false` for anything else, as Node does.
 */
export function createVmBuiltins(): VmBuiltins {
  const contexts = new WeakSet<object>();

  /** A sandbox global: an object whose reads fall back to the real global where it must. */
  const makeContext = (sandbox: Record<string, unknown>): Record<string, unknown> => {
    const proxy = new Proxy(sandbox, {
      has: (target, key) => (typeof key === 'string' ? key in target : false),
      get: (target, key) => (key === Symbol.unscopables ? undefined : target[key as string]),
      set: (target, key, value) => {
        target[key as string] = value;
        return true;
      },
    });
    contexts.add(proxy);
    return proxy;
  };

  /** Compiles `code` and returns the function, with the globals the caller asked for. */
  const compile = (code: string, filename: string, context?: Record<string, unknown>): (...a: unknown[]) => unknown => {
    // `new Function` does not yield a completion value the way `eval` does. `eval` does, which is
    // what `vm.runInNewContext('1+1')` has to return. The sandbox keys are parameters so the code
    // can read them by name; this is not a security boundary (10 §2).
    const keys = context ? Object.keys(context) : [];
    const factory = new Function(...keys, `"use strict";\nreturn eval(${JSON.stringify(`${code}\n//# sourceURL=${filename}`)});`);
    const asFn = factory as unknown as (...a: unknown[]) => unknown;
    return context ? (...args: unknown[]) => asFn(...keys.map((k) => context[k]), ...args) : asFn;
  };

  const runInThisContext = (code: string, opts?: { filename?: string } | string): unknown => {
    const filename = typeof opts === 'string' ? opts : (opts?.filename ?? 'evalmachine.<anonymous>');
    return compile(code, filename)();
  };

  const runInNewContext = (
    code: string,
    sandbox: Record<string, unknown> = {},
    opts?: { filename?: string } | string,
  ): unknown => {
    const filename = typeof opts === 'string' ? opts : (opts?.filename ?? 'evalmachine.<anonymous>');
    return compile(code, filename, makeContext(sandbox))();
  };

  const runInContext = (code: string, context: Record<string, unknown>, opts?: { filename?: string }): unknown => {
    if (!contexts.has(context)) {
      const err = new TypeError('The "contextifiedObject" argument must be a vm context');
      (err as TypeError & { code: string }).code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    return compile(code, opts?.filename ?? 'evalmachine.<anonymous>', context)();
  };

  /** `vm.Script`: compiles once, runs many times. */
  class Script {
    private readonly code: string;
    private readonly filename: string;
    constructor(code: string, opts?: { filename?: string }) {
      this.code = String(code);
      this.filename = opts?.filename ?? 'evalmachine.<anonymous>';
    }

    runInThisContext(): unknown {
      return compile(this.code, this.filename)();
    }

    runInNewContext(sandbox: Record<string, unknown> = {}): unknown {
      return compile(this.code, this.filename, makeContext(sandbox))();
    }

    runInContext(context: Record<string, unknown>): unknown {
      return runInContext(this.code, context, { filename: this.filename });
    }
  }

  /** `vm.createContext` marks an object as a context (returning a proxy). */
  const createContext = (sandbox: Record<string, unknown> = {}): Record<string, unknown> => makeContext(sandbox);

  return {
    vm: {
      Script,
      createContext,
      isContext: (value: unknown): boolean => typeof value === 'object' && value !== null && contexts.has(value),
      runInThisContext,
      runInNewContext,
      runInContext,
      /** `compileFunction` shares `runInThisContext`'s semantics for the callers that use it. */
      compileFunction: (code: string, params: readonly string[] = [], _opts?: unknown) => {
        const fn = new Function(...params, `"use strict";\n${code}`);
        return fn;
      },
      constants: { USE_MAIN_CONTEXT_DEFAULT_LOADER: 1 },
      measureMemory: () => Promise.resolve({ total: { jsMemoryEstimate: 0, jsMemoryRange: [0, 0] } }),
      /** `vm.Module`/`SourceTextModule` are ESM-internal in Node and are not reimplemented (10 §2). */
      SourceTextModule: class {
        constructor() {
          throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: 'vm.SourceTextModule', hint: 'use dynamic import()' });
        }
      },
      SyntheticModule: class {
        constructor() {
          throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: 'vm.SyntheticModule', hint: 'use dynamic import()' });
        }
      },
    },
  };
}
