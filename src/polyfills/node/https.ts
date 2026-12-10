/**
 * `node:https` (10 §5.1). TLS is terminated by the browser, so this is `http` with `encrypted`
 * sockets. Certificates passed to `createServer` are ignored.
 */
import { createHttpBuiltin, type HttpHost } from './http';

/** Builds `node:https`. */
export function createHttpsBuiltin(host: HttpHost): Record<string, unknown> {
  return createHttpBuiltin(host, true);
}
