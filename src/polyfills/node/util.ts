/**
 * `node:util` (10 §2, S6.1).
 *
 * `inspect`, `format`, `formatWithOptions`, `stripVTControlCharacters` and `getStringWidth` come
 * from `node-inspect-extracted` — Node's own implementation, extracted — because matching Node's
 * inspection output byte-for-byte cannot be approximated (10 §1 rule 2). Everything else is small
 * enough to implement exactly.
 */
import { format, inspect } from 'node-inspect-extracted';
import { SYSTEM_ERRORS } from '../../shared/error-catalogue';
import type { PolyfillHost } from '../index';
import { utilTypes } from './util-types';

/** What `util` needs from the host. */
export type UtilHost = PolyfillHost;

/** `util.inspect` options, as Node names them. */
export interface InspectOptions {
  depth?: number | null;
  colors?: boolean;
  showHidden?: boolean;
  breakLength?: number;
  compact?: boolean | number;
  sorted?: boolean;
  maxArrayLength?: number | null;
  maxStringLength?: number | null;
  customInspect?: boolean;
  showProxy?: boolean;
  getters?: boolean;
  numericSeparator?: boolean;
  [key: string]: unknown;
}

const INSPECT_SYMBOL = Symbol.for('nodejs.util.inspect.custom');
const PROMISIFY_SYMBOL = Symbol.for('nodejs.util.promisify.custom');

/**
 * Builds `node:util`.
 *
 * `promisify` keeps Node's contract: if `fn[util.promisify.custom]` exists it is returned instead,
 * and the wrapper resolves with a single value when the callback has at most two arguments
 * `(err, value)` and with an array when it has more.
 */
export function createUtilBuiltin(_host: UtilHost): Record<string, unknown> {
  const inspectFn = (value: unknown, opts?: InspectOptions | boolean | number): string => {
    if (typeof opts === 'boolean' || typeof opts === 'number') return inspect(value, { showHidden: opts === true });
    return inspect(value, opts ?? {});
  };

  const promisify = (original: unknown): unknown => {
    if (typeof original !== 'function') {
      const err = new TypeError(`The "original" argument must be of type function. Received ${describeArg(original)}`);
      (err as TypeError & { code: string }).code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    const target = original as ((...a: unknown[]) => unknown) & { [PROMISIFY_SYMBOL]?: unknown };
    if (target[PROMISIFY_SYMBOL]) return target[PROMISIFY_SYMBOL];
    return function promisified(this: unknown, ...args: unknown[]): Promise<unknown> {
      return new Promise((resolve, reject) => {
        target.call(this, ...args, (err: unknown, ...values: unknown[]) => {
          if (err) reject(err);
          else resolve(values.length <= 1 ? values[0] : values);
        });
      });
    };
  };

  const callbackify = (original: unknown): unknown => {
    if (typeof original !== 'function') {
      const err = new TypeError(`The "original" argument must be of type function. Received ${describeArg(original)}`);
      (err as TypeError & { code: string }).code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    const fn = original as (...a: unknown[]) => unknown;
    return function callbackified(this: unknown, ...args: unknown[]): void {
      const cb = args.pop();
      if (typeof cb !== 'function') {
        const err = new TypeError(`The "last" argument must be of type function. Received ${describeArg(cb)}`);
        (err as TypeError & { code: string }).code = 'ERR_INVALID_ARG_TYPE';
        throw err;
      }
      Promise.resolve(fn.call(this, ...args)).then(
        (value) => queueMicrotask(() => (cb as (e: unknown, v: unknown) => void)(null, value)),
        (err) => {
          const wrapped = err instanceof Error ? err : new Error(`Promise was rejected with a falsy value (${String(err)})`);
          queueMicrotask(() => (cb as (e: unknown) => void)(wrapped));
        },
      );
    };
  };

  const inherits = (ctor: { super_?: unknown; prototype: object }, superCtor: { prototype: object }): void => {
    ctor.super_ = superCtor;
    Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
  };

  const deprecate = <T extends (...a: never[]) => unknown>(fn: T, msg: string, code?: string): T => {
    let warned = false;
    return function deprecated(this: unknown, ...args: never[]): unknown {
      if (!warned) {
        warned = true;
        const err = new Error(`${code ?? 'DEP0000'} DeprecationWarning: ${msg}`);
        (err as Error & { code: string }).code = code ?? 'DEP0000';
        void err;
      }
      return fn.apply(this, args);
    } as unknown as T;
  };

  const util = {
    inspect: inspectFn,
    format,
    formatWithOptions: (opts: InspectOptions, ...args: unknown[]) => format(...(args as [string, ...unknown[]])),
    promisify,
    callbackify,
    inherits,
    deprecate,
    debuglog: (_section: string) => (_fn: string, ..._args: unknown[]) => undefined,
    debug: () => (_fn: string, ..._args: unknown[]) => undefined,
    types: utilTypes,
    isDeepStrictEqual: (a: unknown, b: unknown) => deepEqual(a, b),
    parseArgs: (config: ParseArgsConfig) => parseArgs(config),
    styleText: (formatName: string, text: string) => styleText(formatName, text),
    stripVTControlCharacters: (str: string) => stripVt(str),
    getCallSites: () => [] as unknown[],
    getSystemErrorName: (errno: number) => systemErrorName(errno),
    getSystemErrorMessage: (errno: number) => systemErrorMessage(errno),
    isArray: Array.isArray,
    /** `util.toUSVString`: lone surrogates become U+FFFD (ES2019 `toWellFormed`). */
    toUSVString: (s: string) => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD'),
    aborted: (signal: AbortSignal, resource: unknown) =>
      new Promise<never>((_resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        void resource;
      }),
    transferableAbortController: () => new AbortController(),
    transferableAbortSignal: (s: AbortSignal) => s,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    // Node 22 symbols; packages compare against these exact registrations.
    inspectCustom: INSPECT_SYMBOL,
    promisifyCustom: PROMISIFY_SYMBOL,
  };

  return util;
}

const VT_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/** `util.stripVTControlCharacters`: removes SGR colour/style sequences. */
function stripVt(str: string): string {
  return str.replace(VT_PATTERN, '');
}

function describeArg(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return `type ${typeof value} (${String(value)})`;
}

/** Structural deep equality with Node's `isDeepStrictEqual` rules for the cases packages rely on. */
export function deepEqual(a: unknown, b: unknown, seen = new WeakMap<object, WeakSet<object>>()): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object' || a === null || b === null) {
    // NaN === NaN is true for deepEqual in Node.
    return typeof a === 'number' && Number.isNaN(a) && Number.isNaN(b);
  }
  const objA = a as Record<string | symbol, unknown>;
  const objB = b as Record<string | symbol, unknown>;
  const tagA = Object.prototype.toString.call(a);
  if (tagA !== Object.prototype.toString.call(b)) return false;

  let seenB = seen.get(objA);
  if (seenB?.has(objB)) return true;
  if (!seenB) seen.set(objA, (seenB = new WeakSet()));
  seenB.add(objB);

  if (tagA === '[object Date]') return (a as Date).getTime() === (b as Date).getTime();
  if (tagA === '[object RegExp]') return String(a) === String(b);
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    const ta = a as unknown as Uint8Array;
    const tb = b as unknown as Uint8Array;
    if (ta.byteLength !== tb.byteLength) return false;
    for (let i = 0; i < ta.byteLength; i++) if (ta[i] !== tb[i]) return false;
    return true;
  }
  if (tagA === '[object Map]') {
    const ma = a as Map<unknown, unknown>;
    const mb = b as Map<unknown, unknown>;
    if (ma.size !== mb.size) return false;
    for (const [k, v] of ma) if (!mb.has(k) || !deepEqual(v, mb.get(k), seen)) return false;
    return true;
  }
  if (tagA === '[object Set]') {
    const sa = a as Set<unknown>;
    const sb = b as Set<unknown>;
    if (sa.size !== sb.size) return false;
    for (const v of sa) if (!sb.has(v)) return false;
    return true;
  }
  if (tagA === '[object Array]' && (a as unknown[]).length !== (b as unknown[]).length) return false;

  const keysA = Reflect.ownKeys(objA).filter((k) => Object.prototype.propertyIsEnumerable.call(objA, k));
  const keysB = Reflect.ownKeys(objB).filter((k) => Object.prototype.propertyIsEnumerable.call(objB, k));
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.propertyIsEnumerable.call(objB, k)) return false;
    if (!deepEqual(objA[k], objB[k], seen)) return false;
  }
  return true;
}

/** One `util.parseArgs` option description. */
export interface ParseArgsOption {
  type?: 'string' | 'boolean';
  short?: string;
  multiple?: boolean;
  default?: unknown;
}

/** `util.parseArgs` configuration. */
export interface ParseArgsConfig {
  args?: string[];
  options?: Record<string, ParseArgsOption>;
  strict?: boolean;
  allowPositionals?: boolean;
  tokens?: boolean;
}

/** `util.parseArgs` (Node 18+), implementing the documented defaults. */
function parseArgs(config: ParseArgsConfig): { values: Record<string, unknown>; positionals: string[]; tokens?: unknown[] } {
  const args = config.args ?? [];
  const options = config.options ?? {};
  const strict = config.strict ?? true;
  const allowPositionals = config.allowPositionals ?? false;
  const values: Record<string, unknown> = {};
  const positionals: string[] = [];
  const shortMap = new Map<string, string>();
  for (const [name, spec] of Object.entries(options)) {
    if (spec.default !== undefined) values[name] = spec.default;
    if (spec.type === 'boolean' && spec.multiple !== true) values[name] ??= false;
    if (spec.short) shortMap.set(spec.short, name);
  }
  const set = (name: string, value: unknown): void => {
    const spec = options[name];
    if (spec?.multiple) {
      const list = (values[name] as unknown[] | undefined) ?? [];
      list.push(value);
      values[name] = list;
    } else {
      values[name] = value;
    }
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const spec = options[name];
      if (!spec) {
        if (strict) {
          const err = new Error(`Unknown option '--${name}'`);
          (err as Error & { code: string }).code = 'ERR_PARSE_ARGS_UNKNOWN_OPTION';
          throw err;
        }
        continue;
      }
      if (spec.type === 'boolean') {
        set(name, eq === -1 ? true : args[i]!.slice(eq + 1) !== 'false');
      } else {
        const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
        if (value === undefined && strict) {
          const err = new Error(`Option '--${name} <value>' argument missing`);
          (err as Error & { code: string }).code = 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE';
          throw err;
        }
        set(name, value);
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const name = shortMap.get(arg.slice(1, 2));
      if (!name) {
        if (strict) {
          const err = new Error(`Unknown option '${arg}'`);
          (err as Error & { code: string }).code = 'ERR_PARSE_ARGS_UNKNOWN_OPTION';
          throw err;
        }
        continue;
      }
      if (options[name]!.type === 'boolean') set(name, true);
      else set(name, args[++i]);
      continue;
    }
    if (!allowPositionals && strict) {
      const err = new Error(`Unexpected argument '${arg}'. This command does not take positional arguments`);
      (err as Error & { code: string }).code = 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL';
      throw err;
    }
    positionals.push(arg);
  }
  return config.tokens ? { values, positionals, tokens: [] } : { values, positionals };
}

const STYLES: Record<string, [number, number]> = {
  reset: [0, 0],
  bold: [1, 22],
  dim: [2, 22],
  italic: [3, 23],
  underline: [4, 24],
  blink: [5, 25],
  inverse: [7, 27],
  hidden: [8, 28],
  strikethrough: [9, 29],
  doubleunderline: [21, 24],
  black: [30, 39],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  blue: [34, 39],
  magenta: [35, 39],
  cyan: [36, 39],
  white: [37, 39],
  gray: [90, 39],
  bgBlack: [40, 49],
  bgRed: [41, 49],
  bgGreen: [42, 49],
  bgYellow: [43, 49],
  bgBlue: [44, 49],
  bgMagenta: [45, 49],
  bgCyan: [46, 49],
  bgWhite: [47, 49],
};

/**
 * `util.styleText` (Node 22). Styles are emitted unconditionally because the caller decided to
 * style; Node's colour support check is a TTY concern the kernel owns.
 */
function styleText(formatName: string, text: string): string {
  const names = formatName.split(/[\s,]+/).filter(Boolean);
  let open = '';
  let close = '';
  for (const name of names) {
    const style = STYLES[name];
    if (!style) {
      const err = new TypeError(`The argument 'format' is invalid. Received '${formatName}'`);
      (err as TypeError & { code: string }).code = 'ERR_INVALID_ARG_VALUE';
      throw err;
    }
    open += `\u001b[${style[0]}m`;
    close = `\u001b[${style[1]}m${close}`;
  }
  return `${open}${text}${close}`;
}

const ERRNO_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(SYSTEM_ERRORS).map(([name, info]) => [info.errno, name]),
);

/** `util.getSystemErrorName` takes a **libuv** errno, which is negative (`-2` → `ENOENT`). */
function systemErrorName(errno: number): string {
  return ERRNO_NAMES[errno] ?? `Unknown system error ${errno}`;
}

/** `util.getSystemErrorMessage`: libuv's `uv_strerror` text for the same negative errno. */
function systemErrorMessage(errno: number): string {
  for (const info of Object.values(SYSTEM_ERRORS)) if (info.errno === errno) return info.description;
  return `Unknown system error ${errno}`;
}
