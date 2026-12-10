/**
 * `VirtualWebSocket` (11 §6, S7.5). The live patch lives inside {@link bridgeScript} so the
 * Service Worker can inject it before guest scripts. This module documents the contract and
 * exposes helpers used by unit tests.
 */

/** True when a WebSocket URL should be virtualised (same host, localhost, or 127.0.0.1). */
export function shouldVirtualizeWebSocket(url: string, pageHost: string): boolean {
  try {
    const parsed = new URL(url, `https://${pageHost}`);
    return parsed.host === pageHost || parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}
