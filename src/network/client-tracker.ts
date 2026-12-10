/**
 * Path-mode client tracking (11 §4.2, S7.3).
 *
 * A navigation to `/__virtual__/{id}/{port}/…` remembers `clientId → {id, port}`. Later
 * root-relative fetches from that client (`/src/main.tsx`) reuse it. When `clientId` is empty,
 * the first path segment (`/@vite`, `/src`) is an LRU claim of 512 entries.
 */
import { CLIENT_CLAIMS_LRU } from '../shared/constants';

/** Where a preview request should be forwarded. */
export interface VirtualTarget {
  instanceId: string;
  port: number;
  /** Path the guest server sees, always starting with `/`. */
  path: string;
}

const VIRTUAL = /^\/__virtual__\/([^/]+)\/(\d+)(\/.*)?$/;

/** Parses a path-mode URL. Returns null when it is not under `/__virtual__/`. */
export function parseVirtual(pathname: string): VirtualTarget | null {
  const match = VIRTUAL.exec(pathname);
  if (!match?.[1] || match[2] === undefined) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return null;
  const rest = match[3] && match[3].length > 0 ? match[3] : '/';
  return { instanceId: decodeURIComponent(match[1]), port, path: rest };
}

/** Paths the Service Worker must never claim (11 §4.3). */
export function isRelayAsset(pathname: string): boolean {
  return pathname === '/__nn_relay__.html' || pathname === '/__runtime_sw__.js';
}

/** Remembers which preview client belongs to which instance and port. */
export class ClientTracker {
  private readonly clients = new Map<string, { instanceId: string; port: number }>();
  /** First path segment → claim. Map order is LRU (oldest first). */
  private readonly claims = new Map<string, { instanceId: string; port: number }>();

  /** Records a navigation that established a client. */
  note(clientId: string, target: VirtualTarget): void {
    if (clientId) this.clients.set(clientId, { instanceId: target.instanceId, port: target.port });
    const segment = target.path.split('/').filter(Boolean)[0];
    if (!segment) return;
    const key = `/${segment}`;
    this.claims.delete(key);
    this.claims.set(key, { instanceId: target.instanceId, port: target.port });
    while (this.claims.size > CLIENT_CLAIMS_LRU) {
      const oldest = this.claims.keys().next().value;
      if (oldest === undefined) break;
      this.claims.delete(oldest);
    }
  }

  /**
   * Resolves a fetch. Virtual URLs win. Otherwise `preview-session`, the client's last navigation,
   * the referrer's virtual prefix, then a first-segment claim.
   */
  resolve(input: { pathname: string; clientId?: string; referrer?: string; search?: string }): VirtualTarget | null {
    const direct = parseVirtual(input.pathname);
    if (direct) return direct;
    const fromSession = parsePreviewSession(input.search);
    if (fromSession) return { ...fromSession, path: input.pathname || '/' };
    const known = input.clientId ? this.clients.get(input.clientId) : undefined;
    if (known) return { ...known, path: input.pathname || '/' };
    if (input.referrer) {
      try {
        const fromReferrer = parseVirtual(new URL(input.referrer).pathname);
        if (fromReferrer) return { instanceId: fromReferrer.instanceId, port: fromReferrer.port, path: input.pathname || '/' };
      } catch {
        // A non-URL referrer is not a preview navigation.
      }
    }
    const segment = input.pathname.split('/').filter(Boolean)[0];
    const claim = segment ? this.claims.get(`/${segment}`) : undefined;
    if (claim) return { ...claim, path: input.pathname || '/' };
    return null;
  }
}

/** Parses `?preview-session={instanceId}:{port}` from a search string (11 §4.2). */
export function parsePreviewSession(search?: string): { instanceId: string; port: number } | null {
  if (!search) return null;
  try {
    const value = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search).get('preview-session');
    if (!value) return null;
    const cut = value.lastIndexOf(':');
    if (cut <= 0) return null;
    const instanceId = value.slice(0, cut);
    const port = Number(value.slice(cut + 1));
    if (!instanceId || !Number.isInteger(port) || port < 0 || port > 65535) return null;
    return { instanceId, port };
  } catch {
    return null;
  }
}

/** COEP/CORP (and COOP on documents) on every synthesised preview response (11 §5.3). */
export function addIsolationHeaders(headers: Headers, isDocument: boolean): void {
  headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  if (isDocument) headers.set('Cross-Origin-Opener-Policy', 'same-origin');
}
