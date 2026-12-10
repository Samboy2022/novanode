/**
 * Unsupported-API reporting and stub modules (10 §2, S6.6 / P6.T7).
 *
 * Golden rule 6: unsupported must be **loud**. A package that reaches `cluster.fork()` must get an
 * `ERR_NOT_SUPPORTED_IN_BROWSER` naming the API, with a hint where a real alternative exists — never
 * a silent no-op, which would make the failure appear much later and somewhere else.
 *
 * `NATIVE_MODULE_HINTS` is the table shared with 12 §9: it is the "you cannot install this here, use
 * X instead" advice for native/wasm-hostile packages, and it is what makes an otherwise unexplained
 * install failure actionable.
 */
import { novaError } from '../../shared/errors';

/**
 * Native packages that cannot work in the browser, with the pure-JS/WASM replacement to suggest.
 * Shared with the package manager (12 §9) so install-time and run-time advice agree.
 */
export const NATIVE_MODULE_HINTS: Readonly<Record<string, string>> = {
  sharp: '@jsquash/* (e.g. @jsquash/webp, @jsquash/resize)',
  bcrypt: 'bcryptjs',
  'better-sqlite3': 'node:sqlite (built in) or sql.js',
  sqlite3: 'node:sqlite (built in) or sql.js',
  canvas: 'node-canvas-webgl is not available; use the Canvas 2D API of an OffscreenCanvas',
  puppeteer: 'there is no separate browser to drive inside the runtime',
  playwright: 'there is no separate browser to drive inside the runtime',
  'node-gyp': 'native addons cannot be built in the browser',
  fsevents: 'not needed: fs.watch is used instead on Linux',
  'bufferutil': 'a pure-JS fallback is used by ws automatically',
  'utf-8-validate': 'a pure-JS fallback is used by ws automatically',
  sodium: '@noble/ciphers / @noble/hashes cover most uses',
  argon2: 'a WASM build (argon2-browser) works; the native addon does not',
  'cpu-features': 'there is no CPU feature probing in the browser',
  'pg-native': 'use the pure-JS `pg` transport',
  grpc: 'not available; use HTTP or WebSocket',
};

/** Returns the hint for a package, or a general one. */
export function nativeHintFor(pkg: string): string {
  return NATIVE_MODULE_HINTS[pkg] ?? 'look for a pure-JavaScript or WASM alternative';
}

/** A stub member: calling it throws the loud error; reading it is allowed. */
function unsupportedFn(api: string, hint?: string): (...args: unknown[]) => never {
  return () => {
    throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', hint === undefined ? { api } : { api, hint }, { details: { api } });
  };
}

/**
 * Builds a module whose **members throw on call** instead of existing as empty objects.
 *
 * Node's own shape matters: packages do `typeof cluster.fork === 'function'` before calling it, so
 * the member must exist; they then call it and get a clear error rather than `TypeError: not a
 * function`, which reads like a bug in the runtime.
 */
export function createUnsupportedModule(name: string, members: readonly string[], hint?: string): Record<string, unknown> {
  const out: Record<string, unknown> = { default: {} };
  for (const member of members) out[member] = unsupportedFn(`${name}.${member}`, hint);
  return out;
}

/** Which members each stubbed builtin presents (10 §2 "deliberately unsupported"). */
export const UNSUPPORTED_MODULES: Readonly<Record<string, readonly string[]>> = {
  // `cluster` cannot exist: there is no process forking in a browser tab.
  cluster: ['fork', 'setupPrimary', 'setupMaster', 'disconnect', 'isPrimary', 'isMaster', 'isWorker', 'workers', 'schedulingPolicy'],
  inspector: ['open', 'close', 'url', 'waitForDebugger', 'Session', 'console'],
  'inspector/promises': ['open', 'close', 'url', 'waitForDebugger', 'Session', 'console'],
  dgram: ['createSocket', 'Socket'],
  trace_events: ['createTracing', 'getEnabledCategories'],
  http2: ['createServer', 'createSecureServer', 'connect', 'Http2ServerRequest', 'Http2ServerResponse'],
  // `tls` is a P2 stub until certificates have somewhere to go (10 §2). `createServer` does not
  // silently become `net` — that would accept connections the guest thinks are encrypted.
  tls: ['createServer', 'connect', 'TLSSocket', 'Server'],
  repl: ['start', 'startMultiple'],
  worker_threads: [],
};

/** The hint shown for a stubbed builtin, if one exists. */
const MODULE_HINTS: Readonly<Record<string, string>> = {
  cluster: 'there is one browser tab; use worker_threads or child_process for concurrency',
  dgram: 'UDP sockets do not exist in a browser; use fetch, WebSocket or WebRTC',
  http2: 'browsers only speak HTTP/1.1 through fetch and WebSocket',
  tls: 'the preview origin is already HTTPS; guest TLS certificates are not terminated here',
  inspector: 'use the browser developer tools instead',
  trace_events: 'use performance.mark()/measure() and the Performance panel',
  repl: 'run a script file, or start the NovaNode shell',
};

/** Returns the hint for a stubbed builtin. */
export function moduleHintFor(name: string): string | undefined {
  return MODULE_HINTS[name];
}

/**
 * The error for requiring a builtin that has no implementation at all.
 *
 * Distinct from an unsupported *member*: this is "the module does not exist here", which is what a
 * guest sees for a builtin the runtime has not implemented yet (S6.2–S6.5 land them progressively).
 */
export function unimplementedBuiltinError(name: string): Error {
  return novaError('ERR_NOT_SUPPORTED', { api: `node:${name}` });
}

/**
 * Package name for a `.node` path: the `node_modules` folder when there is one, otherwise the
 * file name without the extension (`…/node_modules/sharp/build/Release/sharp.node` → `sharp`).
 */
export function addonPackageName(file: string): string {
  const parts = file.split('/');
  const at = parts.lastIndexOf('node_modules');
  const scoped = at >= 0 ? parts[at + 1] : undefined;
  if (scoped?.startsWith('@') && parts[at + 2]) return `${scoped}/${parts[at + 2]}`;
  if (scoped) return scoped;
  const base = parts[parts.length - 1] ?? file;
  return base.replace(/\.node$/, '');
}

/** The error for a native addon (`.node`), with the shared hint table applied. */
export function nativeAddonError(path: string, pkg: string): Error {
  return novaError('ERR_NATIVE_ADDON', { package: pkg, alternative: nativeHintFor(pkg) }, { path });
}
