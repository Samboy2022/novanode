/**
 * NovaNode error catalogue (03 §1.3, BUILD-PLAN P1.T4.2–P1.T4.5).
 *
 * Messages are keyed by code with English defaults so they can be translated later (NFR-14).
 * Codes that Node itself defines (`ERR_UNKNOWN_BUILTIN_MODULE`, …) keep Node's exact wording and
 * error class, so guest code that matches on them behaves as in real Node.
 */

/** Parameters interpolated into a catalogue message. */
export type ErrorParams = Readonly<Record<string, string | number | undefined>>;

/** One catalogue entry. */
export interface CatalogueEntry {
  /** Builds the one-sentence message (no trailing period, like Node). */
  message: (p: ErrorParams) => string;
  /** What to do next, one sentence, shown to users (03 §1.3). */
  hint?: (p: ErrorParams) => string;
  /** For codes Node defines: the class Node throws (used by polyfills to mimic Node). */
  nodeClass?: 'Error' | 'TypeError' | 'RangeError';
}

const v = (p: ErrorParams, key: string, fallback = '?'): string => String(p[key] ?? fallback);

/** Base URL of the error docs pages (`docs/errors/<CODE>.md`, published with the docs site). */
export const ERROR_DOCS_BASE = 'https://docs.novanode.dev/errors/';

/** Every NovaNode `ERR_*` code. Node system codes (`ENOENT`, …) live in {@link SYSTEM_ERRORS}. */
export const ERROR_CATALOGUE = {
  ERR_RUNTIME_EXISTS: {
    message: (p) => `A runtime with instanceId "${v(p, 'instanceId')}" already exists in this tab`,
    hint: () => 'Dispose the existing runtime or pass a new instanceId.',
  },
  ERR_NOT_ISOLATED: {
    message: (p) => `${v(p, 'feature', 'This feature')} needs a cross-origin isolated page`,
    hint: () => 'Serve the page with COOP/COEP headers (see setup guide).',
  },
  ERR_FEATURE_UNAVAILABLE_DEGRADED: {
    message: (p) => `${v(p, 'feature', 'This feature')} is unavailable in degraded mode`,
    hint: (p) => (p.alternative ? `Use ${v(p, 'alternative')}, or open in Chrome, Edge or Firefox for full mode.` : 'Open in Chrome, Edge or Firefox for full mode.'),
  },
  ERR_SYNC_UNAVAILABLE: {
    message: (p) => `${v(p, 'api', 'Synchronous call')} needs shared memory, which is unavailable in degraded mode`,
    hint: (p) => (p.hint ? String(p.hint) : 'Use the async child_process API.'),
  },
  ERR_UNKNOWN_BUILTIN_MODULE: {
    message: (p) => `No such built-in module: ${v(p, 'name')}`,
    nodeClass: 'Error',
  },
  ERR_NOT_SUPPORTED_IN_BROWSER: {
    message: (p) => `${v(p, 'api', 'This API')} is not supported in the browser`,
    hint: (p) => (p.hint ? String(p.hint) : 'Use fetch() or an HTTP API instead.'),
  },
  ERR_NOT_SUPPORTED: {
    message: (p) => `${v(p, 'api', 'This API')} is not supported`,
  },
  ERR_NATIVE_ADDON: {
    message: (p) => `${v(p, 'package', 'This package')} needs a native addon (.node binary), which cannot run in the browser`,
    hint: (p) => `This package needs a native binary. Try ${v(p, 'alternative', 'a pure-JavaScript alternative')}.`,
  },
  ERR_EGRESS_CORS: {
    message: (p) => `Request to ${v(p, 'url')} was blocked by CORS`,
    hint: () => 'The server must allow CORS, or configure an egress proxy.',
  },
  ERR_EGRESS_BLOCKED: {
    message: (p) => `Request to ${v(p, 'url')} was blocked by the egress policy`,
    hint: () => 'Guest code may not call the host origin; add the URL to the egress allow-list if this is intended.',
  },
  ERR_REGISTRY_UNREACHABLE: {
    message: (p) => `Could not reach the npm registry${p.name ? ` for ${v(p, 'name')}` : ''}`,
    hint: () => 'Check the package name and your connection.',
  },
  ERR_PACKAGE_NOT_FOUND: {
    message: (p) => `404 Not Found - ${v(p, 'name')}`,
    hint: () => 'Check the package name for typos.',
  },
  ERR_INTEGRITY: {
    message: (p) => `Integrity check failed for ${v(p, 'name')}`,
    hint: () => 'The download was corrupted; retry.',
  },
  ERR_PEER_CONFLICT: {
    message: (p) => `Conflicting peer dependency: ${v(p, 'detail')}`,
    hint: () => 'Install matching versions or use --force.',
  },
  ERR_MEMORY_BUDGET: {
    message: (p) => `Memory budget of ${v(p, 'budgetMb')} MiB exceeded`,
    hint: () => 'Delete files or raise memoryBudgetMb.',
  },
  ERR_PROCESS_LIMIT: {
    message: (p) => `Process limit of ${v(p, 'max')} reached`,
    hint: () => 'Stop unused processes.',
  },
  ERR_WORKER_CRASHED: {
    message: (p) => `Process ${v(p, 'pid')} crashed${p.reason ? `: ${v(p, 'reason')}` : ''}`,
    hint: () => 'See runtime.diagnostics() for the crash report.',
  },
  ERR_ARTIFACT_MISMATCH: {
    message: (p) => `Build mismatch: SDK is ${v(p, 'sdk')} but ${v(p, 'artifact')} is ${v(p, 'found')}`,
    hint: () => 'Reload the page; serve __worker__.js and the Service Worker with Cache-Control: no-cache.',
  },
  ERR_PACKAGE_PATH_NOT_EXPORTED: {
    message: (p) =>
      p.subpath === '.' || p.subpath === undefined
        ? `No "exports" main defined in ${v(p, 'packageJson')}`
        : `Package subpath '${v(p, 'subpath')}' is not defined by "exports" in ${v(p, 'packageJson')}`,
    nodeClass: 'Error',
  },
  ERR_REQUIRE_ASYNC_MODULE: {
    message: () =>
      'require() cannot be used on an ESM graph with top-level await. Use import() instead. To see where the top-level await comes from, use --experimental-print-required-tla.',
    nodeClass: 'Error',
  },
  ERR_TAR_PATH: {
    message: (p) => `Refusing to extract "${v(p, 'entry')}" from ${v(p, 'package')}: path escapes the package directory`,
    hint: () => 'The package tarball is malformed or malicious; it was not installed.',
  },
  ERR_INTERNAL: {
    message: (p) => `Internal error${p.detail ? `: ${v(p, 'detail')}` : ''}`,
    hint: () => 'This is a NovaNode bug; please report it with runtime.diagnostics().',
  },
  ERR_INVALID_ARG_VALUE: {
    message: (p) => `The argument '${v(p, 'name')}' ${v(p, 'reason', 'is invalid')}. Received ${v(p, 'received')}`,
    nodeClass: 'TypeError',
  },
} as const satisfies Record<string, CatalogueEntry>;

/** Union of every catalogued `ERR_*` code. */
export type NovaErrorCode = keyof typeof ERROR_CATALOGUE;

/** A Linux/libuv system error: errno number (Linux values) and libuv's description. */
export interface SystemErrorInfo {
  errno: number;
  description: string;
}

/**
 * Node system error codes used by the runtime. Errno values are **Linux** values because the
 * runtime reports `process.platform === 'linux'` (FR-6.7); descriptions are libuv's `uv_strerror`.
 */
export const SYSTEM_ERRORS = {
  EPERM: { errno: -1, description: 'operation not permitted' },
  ENOENT: { errno: -2, description: 'no such file or directory' },
  EINTR: { errno: -4, description: 'interrupted system call' },
  EBADF: { errno: -9, description: 'bad file descriptor' },
  EAGAIN: { errno: -11, description: 'resource temporarily unavailable' },
  EACCES: { errno: -13, description: 'permission denied' },
  EBUSY: { errno: -16, description: 'resource busy or locked' },
  EEXIST: { errno: -17, description: 'file already exists' },
  ENOTDIR: { errno: -20, description: 'not a directory' },
  EISDIR: { errno: -21, description: 'illegal operation on a directory' },
  EINVAL: { errno: -22, description: 'invalid argument' },
  EMFILE: { errno: -24, description: 'too many open files' },
  ENOSPC: { errno: -28, description: 'no space left on device' },
  ENAMETOOLONG: { errno: -36, description: 'name too long' },
  ENOSYS: { errno: -38, description: 'function not implemented' },
  ENOTEMPTY: { errno: -39, description: 'directory not empty' },
  ELOOP: { errno: -40, description: 'too many symbolic links encountered' },
  EADDRINUSE: { errno: -98, description: 'address already in use' },
  ETIMEDOUT: { errno: -110, description: 'connection timed out' },
  // getaddrinfo error (c-ares/libuv), not a kernel errno: Node reports errno -3008.
  ENOTFOUND: { errno: -3008, description: 'getaddrinfo ENOTFOUND' },
} as const satisfies Record<string, SystemErrorInfo>;

/** Union of supported system error codes. */
export type SystemErrorCode = keyof typeof SYSTEM_ERRORS;
