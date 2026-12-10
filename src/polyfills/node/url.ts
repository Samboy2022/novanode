/**
 * `node:url` (10 §2, S6.3).
 *
 * WHATWG `URL`/`URLSearchParams` are the browser's own, which is what Node 22 exposes too. On top of
 * those this adds the pieces Node owns:
 *
 * - `url.parse` / `url.format` / `url.resolve`, the **legacy** API. Deprecated in Node but still
 *   used by a great many packages, so it is implemented rather than aliased to `new URL` — the two
 *   disagree (legacy keeps unescaped path characters, no trailing slash normalisation).
 * - `fileURLToPath` / `pathToFileURL` / `urlToHttpOptions`.
 * - `domainToASCII` / `domainToUnicode` via the vendored `punycode`, matching Node's IDNA behaviour
 *   for the cases packages hit (they call it to normalise a hostname, not to validate IDN).
 */
import * as punycodeVendor from 'punycode/';
import { createPosixPath } from '../../shared/path';

/** Minimal shape of the vendored `punycode` module. */
interface Punycode {
  toASCII(domain: string): string;
  toUnicode(domain: string): string;
}

/** The legacy `url.parse` result. */
export interface LegacyUrlObject {
  protocol?: string | null;
  slashes?: boolean | null;
  auth?: string | null;
  host?: string | null;
  port?: string | null;
  hostname?: string | null;
  hash?: string | null;
  search?: string | null;
  query?: string | Record<string, string | string[]> | null;
  pathname?: string | null;
  path?: string | null;
  href?: string | null;
}

const PROTOCOL_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:)?(\/\/)?([^/?#]*)([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/;

/**
 * Node's legacy `url.parse`.
 *
 * Parses into the documented `Url` fields, honouring `parseQueryString` (`slashesDenoteHost` decides
 * whether `//host` is a host or a path, as in Node).
 */
export function parse(
  input: string,
  parseQueryString = false,
  slashesDenoteHost = false,
): LegacyUrlObject {
  const str = String(input);
  // `host/path` without a scheme: Node only treats the first segment as a host with slashesDenoteHost
  // or a recognised special prefix.
  const normalised = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(str) || str.startsWith('//') || !slashesDenoteHost ? str : `//${str}`;
  const m = PROTOCOL_RE.exec(normalised);
  if (!m) return { href: str, path: str, pathname: str };

  const protocol = m[1] ?? null;
  const slashes = m[2] === '//' ? true : null;
  let auth: string | null = null;
  let hostname: string | null = null;
  let port: string | null = null;
  const hostPart = m[3] ?? '';
  if (!hostPart && slashes) {
    // `file:///x`, `http:///x`: `//` with no authority. Node reports '' for both host fields.
    hostname = '';
  } else if (hostPart) {
    const at = hostPart.lastIndexOf('@');
    const hostOnly = at === -1 ? hostPart : hostPart.slice(at + 1);
    if (at !== -1) auth = hostPart.slice(0, at);
    // `host:port`, being careful with IPv6 `[::1]:80`.
    const portMatch = /^\[([^\]]*)\](?::(\d*))?$|^([^:]*)(?::(\d*))?$/.exec(hostOnly);
    hostname = portMatch?.[1] ?? portMatch?.[3] ?? null;
    port = portMatch?.[2] ?? portMatch?.[4] ?? null;
  }
  const pathname = m[4] || (hostPart ? '/' : '');
  const search = m[5] ?? null;
  const hash = m[6] ?? null;

  // `host` is `hostname[:port]` without the userinfo, as Node's legacy parser reports it.
  const hostWithoutAuth = hostPart === '' ? (slashes ? '' : null) : auth === null ? hostPart : hostPart.slice(hostPart.lastIndexOf('@') + 1);
  const out: LegacyUrlObject = { href: str, protocol, slashes, auth, host: hostWithoutAuth, port, hostname };
  out.hash = hash;
  out.search = search;
  out.query = search ? (parseQueryString ? parseQuery(search.slice(1)) : search.slice(1)) : null;
  out.pathname = pathname || null;
  out.path = `${pathname || ''}${search || ''}` || null;
  return out;
}

/** Very small `querystring.parse`, inlined to avoid a module cycle at construction time. */
function parseQuery(query: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (!query) return out;
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = decodeURIComponent((eq === -1 ? pair : pair.slice(0, eq)).replace(/\+/g, ' '));
    const value = eq === -1 ? '' : decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, ' '));
    const existing = out[key];
    if (existing === undefined) out[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[key] = [existing, value];
  }
  return out;
}

/** Serialises a legacy `Url` object back to a string (`url.format`). */
export function format(input: LegacyUrlObject | string): string {
  if (typeof input === 'string') return input;
  const {
    protocol,
    slashes,
    auth,
    host,
    hostname,
    port,
    pathname,
    search,
    query,
    hash,
  } = input;

  let out = '';
  if (protocol) out += protocol.endsWith(':') ? protocol : `${protocol}:`;
  if (slashes || (host ?? hostname)) out += '//';
  if (auth) out += `${auth}@`;
  if (host) out += host;
  else if (hostname) out += port ? `${hostname}:${port}` : hostname;
  out += pathname ?? '';
  if (typeof query === 'object' && query !== null) {
    const qs = stringifyQuery(query);
    if (qs) out += `?${qs}`;
  } else if (typeof query === 'string') {
    if (query) out += `?${query}`;
  } else if (search) {
    out += search;
  }
  if (hash) out += hash;
  return out;
}

function stringifyQuery(query: Record<string, string | string[]>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`);
  }
  return parts.join('&');
}

/** `url.resolve(from, to)` — legacy resolution against a base string. */
export function resolve(from: string, to: string): string {
  try {
    return new URL(to, from).href;
  } catch {
    // Not valid against a WHATWG base: fall back to the legacy behaviour of the path join.
    return createPosixPath(() => '/').resolve(from, to);
  }
}

/**
 * `url.fileURLToPath`.
 *
 * Throws Node's `ERR_INVALID_URL_SCHEME` / `ERR_INVALID_FILE_URL_HOST` with the same messages,
 * because packages catch on the code.
 */
export function fileURLToPath(input: string | URL): string {
  const u = typeof input === 'string' ? new URL(input) : input;
  if (u.protocol !== 'file:') {
    const err = new TypeError('The URL must be of scheme file') as TypeError & { code: string };
    err.code = 'ERR_INVALID_URL_SCHEME';
    throw err;
  }
  if (u.hostname !== '' && u.hostname !== 'localhost') {
    const err = new TypeError('File URL host must be "localhost" or empty on linux') as TypeError & { code: string };
    err.code = 'ERR_INVALID_FILE_URL_HOST';
    throw err;
  }
  return decodeURIComponent(u.pathname);
}

/** `url.pathToFileURL`. */
export function pathToFileURL(path: string): URL {
  const absolute = createPosixPath(() => '/').resolve('/', path);
  const u = new URL('file://');
  u.pathname = absolute
    .split('/')
    .map((segment, i) => (i === 0 ? segment : encodeURIComponent(segment)))
    .join('/');
  return u;
}

/** `url.domainToASCII` — `''` for a host that cannot be represented, as Node returns. */
export function domainToASCII(domain: string, puny: Punycode): string {
  try {
    return puny.toASCII(String(domain));
  } catch {
    return '';
  }
}

/** `url.domainToUnicode`. */
export function domainToUnicode(domain: string, puny: Punycode): string {
  try {
    return puny.toUnicode(String(domain));
  } catch {
    return '';
  }
}

/** `url.urlToHttpOptions`: the subset `http.request` reads. */
export function urlToHttpOptions(u: URL): Record<string, unknown> {
  return {
    protocol: u.protocol,
    hostname: u.hostname,
    hash: u.hash,
    search: u.search,
    pathname: u.pathname,
    path: `${u.pathname}${u.search}`,
    href: u.href,
    port: u.port || undefined,
    auth: u.username ? `${u.username}${u.password ? `:${u.password}` : ''}` : undefined,
  };
}

/**
 * Builds the `node:url` module object.
 *
 * `URL`/`URLSearchParams` are the platform's, but they are exposed *through this module* too because
 * packages do `const { URL } = require('node:url')` and expect it to exist.
 */
export function createUrlModule(): Record<string, unknown> {
  return {
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
    Url: class Url {},
    parse,
    format,
    resolve,
    fileURLToPath,
    pathToFileURL,
    domainToASCII: (domain: string) => domainToASCII(domain, punycodeForUrls()),
    domainToUnicode: (domain: string) => domainToUnicode(domain, punycodeForUrls()),
    urlToHttpOptions,
  };
}

/** The vendored `punycode`, used by the IDN helpers (`url.domainToASCII`/`ToUnicode`). */
function punycodeForUrls(): Punycode {
  return punycodeVendor as unknown as Punycode;
}
