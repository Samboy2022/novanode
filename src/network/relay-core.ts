/**
 * Decisions the relay page makes (11 §3.1, S7.2). The page script in `relay.ts` is the IIFE;
 * these functions are what the tests call.
 */
import { RELAY_KEEPALIVE_MS } from '../shared/constants';

export { RELAY_KEEPALIVE_MS };

/**
 * The host origin is the URL hash (`#https://host.example`), and only if it is on the
 * build-time allow-list. Anything else means the relay stays silent.
 */
export function hostOriginFromHash(hash: string, allowed: readonly string[]): string | null {
  const raw = decodeURIComponent(hash.replace(/^#/, ''));
  const origin = raw.startsWith('host=') ? raw.slice('host='.length) : raw;
  if (!origin || !allowed.includes(origin)) return null;
  return origin;
}

/** `attach` is accepted only from an allow-listed window origin (S7.2 AC2). */
export function acceptsAttach(eventOrigin: string, allowed: readonly string[]): boolean {
  return allowed.includes(eventOrigin);
}

/** A relay whose baked build differs from the kernel's must update and reload (T11). */
export function buildMismatch(relayBuild: string, kernelBuild: string): boolean {
  return relayBuild !== kernelBuild;
}
