/**
 * Errors shared by kernel, workers and the SW (03 §1.3, S1.4).
 *
 * - {@link NovaError}: what the public SDK throws. Serialises losslessly to {@link NovaErrorJSON}.
 * - {@link novaError}: builds a catalogued `ERR_*` error with its hint and docs link.
 * - {@link systemError}: Node-shaped system errors (`ENOENT: no such file or directory, open '/x'`)
 *   with `errno`, `code`, `syscall`, `path`, `dest` in Node's property order.
 */
import {
  ERROR_CATALOGUE,
  ERROR_DOCS_BASE,
  SYSTEM_ERRORS,
  type ErrorParams,
  type NovaErrorCode,
  type SystemErrorCode,
} from './error-catalogue';

export { ERROR_CATALOGUE, ERROR_DOCS_BASE, SYSTEM_ERRORS };
export type { CatalogueEntry, ErrorParams, NovaErrorCode, SystemErrorCode, SystemErrorInfo } from './error-catalogue';

/**
 * Serialised form of a {@link NovaError} (03 §1.3). Safe to send across `postMessage`.
 */
export interface NovaErrorJSON {
  /** Node code (`ENOENT`) or NovaNode code (`ERR_…`). */
  code: string;
  /** One sentence. Node codes keep Node's exact wording (no trailing period). */
  message: string;
  /** What to do next, one sentence. */
  hint?: string;
  pid?: number;
  path?: string;
  syscall?: string;
  details?: Record<string, unknown>;
  /** Link to the error's docs page. */
  docs?: string;
}

const OPTIONAL_KEYS = ['hint', 'pid', 'path', 'syscall', 'details', 'docs'] as const;

/**
 * The single error type thrown by NovaNode's public API (03 §1 "Errors are data").
 */
export class NovaError extends Error {
  readonly code: string;
  readonly hint: string | undefined;
  readonly pid: number | undefined;
  readonly path: string | undefined;
  readonly syscall: string | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly docs: string | undefined;

  constructor(init: NovaErrorJSON, options?: { cause?: unknown }) {
    super(init.message, options);
    this.name = 'NovaError';
    this.code = init.code;
    this.hint = init.hint;
    this.pid = init.pid;
    this.path = init.path;
    this.syscall = init.syscall;
    this.details = init.details;
    this.docs = init.docs;
  }

  /** Lossless serialisation to {@link NovaErrorJSON} (absent optional fields are omitted). */
  toJSON(): NovaErrorJSON {
    const out: NovaErrorJSON = { code: this.code, message: this.message };
    for (const key of OPTIONAL_KEYS) {
      const value = this[key];
      if (value !== undefined) (out as unknown as Record<string, unknown>)[key] = value;
    }
    return out;
  }

  /** Rebuilds a {@link NovaError} from its JSON form. `fromJSON(e.toJSON())` deep-equals `e.toJSON()`. */
  static fromJSON(json: NovaErrorJSON): NovaError {
    return new NovaError(json);
  }

  /** Converts anything thrown into a {@link NovaError} (keeps Node `code`/`syscall`/`path`). */
  static from(err: unknown, fallbackCode = 'ERR_INTERNAL'): NovaError {
    if (err instanceof NovaError) return err;
    if (err instanceof Error) {
      const e = err as Error & { code?: unknown; syscall?: unknown; path?: unknown };
      const json: NovaErrorJSON = { code: typeof e.code === 'string' ? e.code : fallbackCode, message: e.message };
      if (typeof e.syscall === 'string') json.syscall = e.syscall;
      if (typeof e.path === 'string') json.path = e.path;
      return new NovaError(json, { cause: err });
    }
    return new NovaError({ code: fallbackCode, message: String(err) });
  }
}

/** Extra fields attached to a catalogued error. */
export interface NovaErrorExtra {
  pid?: number;
  path?: string;
  syscall?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

/**
 * Creates a catalogued NovaNode error, e.g. `novaError('ERR_SYNC_UNAVAILABLE', { api: 'execSync' })`.
 * Message, hint and docs link come from {@link ERROR_CATALOGUE}.
 */
export function novaError(code: NovaErrorCode, params: ErrorParams = {}, extra: NovaErrorExtra = {}): NovaError {
  const entry = ERROR_CATALOGUE[code] as { message: (p: ErrorParams) => string; hint?: (p: ErrorParams) => string };
  const json: NovaErrorJSON = { code, message: entry.message(params) };
  if (entry.hint) json.hint = entry.hint(params);
  if (extra.pid !== undefined) json.pid = extra.pid;
  if (extra.path !== undefined) json.path = extra.path;
  if (extra.syscall !== undefined) json.syscall = extra.syscall;
  if (extra.details !== undefined) json.details = extra.details;
  json.docs = ERROR_DOCS_BASE + code;
  return new NovaError(json, extra.cause === undefined ? undefined : { cause: extra.cause });
}

/** An error Node itself throws with a `code` (e.g. `TypeError` with `ERR_INVALID_ARG_VALUE`). */
export interface NodeCodedError extends Error {
  code: NovaErrorCode;
}

/**
 * Creates an error exactly as Node throws its own coded errors: the catalogue's `nodeClass`
 * (`TypeError`, …) with Node's message and a `code` property. Only for codes Node defines.
 */
export function nodeCodedError(code: NovaErrorCode, params: ErrorParams = {}): NodeCodedError {
  const entry = ERROR_CATALOGUE[code] as { message: (p: ErrorParams) => string; nodeClass?: 'Error' | 'TypeError' | 'RangeError' };
  const Ctor = entry.nodeClass === 'TypeError' ? TypeError : entry.nodeClass === 'RangeError' ? RangeError : Error;
  const err = new Ctor(entry.message(params)) as NodeCodedError;
  err.code = code;
  return err;
}

/** Shape of a Node system error (`fs`, `net`, …). */
export interface SystemError extends Error {
  errno: number;
  code: SystemErrorCode;
  syscall: string;
  path?: string;
  dest?: string;
  hostname?: string;
}

/**
 * Node-shaped system error, exactly like libuv errors in Node 22:
 * `systemError('ENOENT', 'open', '/x')` → `Error: ENOENT: no such file or directory, open '/x'`
 * with own enumerable properties `errno, code, syscall, path[, dest]` in that order.
 */
export function systemError(code: SystemErrorCode, syscall: string, path?: string, dest?: string): SystemError {
  const info = SYSTEM_ERRORS[code];
  let message: string;
  if (code === 'ENOTFOUND') {
    message = `${syscall} ENOTFOUND${path === undefined ? '' : ` ${path}`}`;
  } else {
    message = `${code}: ${info.description}, ${syscall}`;
    if (path !== undefined) message += ` '${path}'`;
    if (dest !== undefined) message += ` -> '${dest}'`;
  }
  const err = new Error(message) as SystemError;
  err.errno = info.errno;
  err.code = code;
  err.syscall = syscall;
  if (code === 'ENOTFOUND') {
    if (path !== undefined) err.hostname = path;
    return err;
  }
  if (path !== undefined) err.path = path;
  if (dest !== undefined) err.dest = dest;
  return err;
}

/**
 * Converts a {@link SystemError} or {@link NovaError} into JSON for crossing the worker boundary.
 * The receiving side rebuilds a Node-shaped error with {@link errorFromJSON}.
 */
export function errorToJSON(err: unknown): NovaErrorJSON {
  if (err instanceof NovaError) return err.toJSON();
  const e = err as Partial<SystemError> | undefined;
  if (e && typeof e.code === 'string' && e.code in SYSTEM_ERRORS && typeof e.syscall === 'string') {
    const json: NovaErrorJSON = { code: e.code, message: e.message ?? e.code, syscall: e.syscall };
    if (typeof e.path === 'string') json.path = e.path;
    if (typeof e.dest === 'string') json.details = { dest: e.dest };
    return json;
  }
  return NovaError.from(err).toJSON();
}

/**
 * Rebuilds an error from {@link NovaErrorJSON}: system codes become Node-shaped errors again,
 * everything else becomes a {@link NovaError}.
 */
export function errorFromJSON(json: NovaErrorJSON): SystemError | NovaError {
  if (json.code in SYSTEM_ERRORS && json.syscall !== undefined) {
    const dest = typeof json.details?.dest === 'string' ? json.details.dest : undefined;
    return systemError(json.code as SystemErrorCode, json.syscall, json.path, dest);
  }
  return NovaError.fromJSON(json);
}
