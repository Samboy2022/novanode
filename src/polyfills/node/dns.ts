/**
 * `node:dns` and `node:dns/promises` (10 §2, S6.3).
 *
 * A browser cannot resolve DNS names, and pretending otherwise would make every package that probes
 * the network hang. So this does exactly what 10 §2 specifies: `localhost` and IPv4 literals resolve,
 * and **anything else is `ENOTFOUND` immediately** — the same error Node gives for a name that does
 * not exist, which is the honest and immediately-actionable answer.
 */
import { systemError } from '../../shared/errors';

/** The subset of `dns` packages actually call. */
const CALLBACK_MEMBERS = [
  'lookup',
  'lookupService',
  'resolve',
  'resolve4',
  'resolve6',
  'resolveCname',
  'resolveMx',
  'resolveNs',
  'resolveTxt',
  'resolveSrv',
  'resolvePtr',
  'resolveNaptr',
  'resolveSoa',
  'reverse',
] as const;

/** `localhost` and IP literals are answerable without a resolver. */
function resolveLocal(hostname: string): { address: string; family: 4 | 6 } | null {
  if (hostname === 'localhost' || hostname === '' || hostname === '::1' || hostname === '127.0.0.1') {
    return { address: '127.0.0.1', family: 4 };
  }
  // IPv4 literal
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(hostname)) return { address: hostname, family: 4 };
  // IPv6 literal (loose check: contains a colon and is valid to URL)
  if (hostname.includes(':')) {
    try {
      new URL(`http://[${hostname}]`);
      return { address: hostname, family: 6 };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Builds `dns` (callback) or `dns/promises`.
 *
 * Both answer from {@link resolveLocal}; everything else rejects with `ENOTFOUND` carrying the
 * hostname, so a package's error handler sees the same shape it would from Node.
 */
export function createDnsBuiltin(promises: boolean): Record<string, unknown> {
  const lookup = (hostname: string): { address: string; family: 4 | 6 } => {
    const hit = resolveLocal(hostname);
    if (!hit) throw systemError('ENOTFOUND', 'getaddrinfo', hostname);
    return hit;
  };

  const call =
    (fn: (...a: unknown[]) => unknown) =>
    (...args: unknown[]): void => {
      const cb = args.pop() as (err: Error | null, value?: unknown) => void;
      Promise.resolve()
        .then(() => fn(...args))
        .then(
          (value) => cb(null, value),
          (err) => cb(err as Error),
        );
    };

  const impl: Record<string, unknown> = {
    lookup: call((hostname: unknown, opts?: unknown) => {
      const hit = lookup(String(hostname));
      // `lookup(host, { all: true })` returns an array of { address, family }.
      if (opts !== null && typeof opts === 'object' && (opts as { all?: boolean }).all) return [hit];
      return hit.address;
    }),
    lookupService: call(() => {
      throw systemError('ENOTFOUND', 'getnameinfo');
    }),
    resolve: call((hostname: unknown) => {
      lookup(String(hostname));
      return ['127.0.0.1'];
    }),
    resolve4: call((hostname: unknown) => {
      lookup(String(hostname));
      return ['127.0.0.1'];
    }),
    resolve6: call((hostname: unknown) => {
      lookup(String(hostname));
      return ['::1'];
    }),
    reverse: call((ip: unknown) => {
      const text = String(ip);
      if (text === '127.0.0.1' || text === '::1') return ['localhost'];
      throw systemError('ENOTFOUND', 'getnameinfo', text);
    }),
  };

  // Every other record type has no answer to give: one shared ENOTFOUND, per 10 §2.
  for (const member of CALLBACK_MEMBERS) {
    if (impl[member]) continue;
    impl[member] = call(() => {
      throw systemError('ENOTFOUND', 'getaddrinfo');
    });
  }

  // Synchronous resolver forms are not implementable; loud rather than a silent empty list.
  impl.getDefaultResultOrder = () => 'verbatim';
  impl.setDefaultResultOrder = () => undefined;
  impl.getServers = () => [];
  impl.setServers = () => undefined;

  if (!promises) return impl;

  // `dns/promises` exposes the same operations returning promises.
  const promised: Record<string, unknown> = {};
  for (const member of [...CALLBACK_MEMBERS, 'getServers', 'setServers']) {
    const source = impl[member] as ((...a: unknown[]) => unknown) | undefined;
    if (typeof source !== 'function') continue;
    promised[member] = (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        // Reuse the callback implementation with a synthetic callback.
        (source as (...a: unknown[]) => void)(...args, (err: Error | null, value?: unknown) =>
          err ? reject(err) : resolve(value),
        );
      });
  }
  promised.Resolver = class Resolver {
    resolve(...args: unknown[]): Promise<unknown> {
      void args;
      return Promise.reject(systemError('ENOTFOUND', 'getaddrinfo'));
    }
    setServers(): void {
      // no resolvers in the browser
    }
  };
  return promised;
}
