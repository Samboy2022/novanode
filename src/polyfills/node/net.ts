/**
 * `node:net` (10 §5.3, S7.1).
 *
 * `createServer().listen` claims a virtual port with `kind: 'net'`, which is what `detect-port`
 * needs: a taken port emits `EADDRINUSE`. `connect` to a remote host is `ERR_NOT_SUPPORTED_IN_BROWSER`.
 * Loopback `connect` is the same error until the duplex pipe lands with the WebSocket bridge; it is
 * loud rather than a socket that never opens.
 */
import { novaError } from '../../shared/errors';
import { HttpRegistry, HttpServer, type HttpHost } from './http';

/** Builds `node:net`. */
export function createNetBuiltin(host: HttpHost): Record<string, unknown> {
  const registry = host.httpRegistry ?? new HttpRegistry();
  return {
    createServer: (): HttpServer => new HttpServer(host, registry, 'net'),
    connect: (portOrOptions: number | Record<string, unknown>, hostName?: string): never => {
      const hostText = typeof portOrOptions === 'object' ? String(portOrOptions.host ?? '') : (hostName ?? '');
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', {
        api: `net.connect(${hostText || 'remote'})`,
        hint: 'only virtual listen() works in the browser; remote TCP sockets are not available',
      });
    },
    Socket: class Socket {},
    Server: HttpServer,
  };
}
