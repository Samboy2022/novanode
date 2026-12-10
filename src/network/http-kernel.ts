/**
 * Kernel side of `http.Server` (S7.1, 10 §5, 11 §7).
 *
 * Workers do not bind sockets. A `server-listen` claims a port in {@link PortRegistry} and the
 * reply is `server-listening`. A later `loopback-request` (guest `http.get` to 127.0.0.1) is
 * forwarded to the owning worker as `http-request`, and the owner's `http-response-*` frames are
 * copied back to the client as `loopback-*`. No Service Worker is involved.
 */
import { errorToJSON } from '../shared/errors';
import type { KernelToSw, KernelToWorker, WorkerToKernel } from '../shared/protocol';
import { PortRegistry, type PortKind } from './port-registry';

/** How {@link HttpKernel} reaches a worker. */
export interface HttpKernelOptions {
  ports?: PortRegistry;
  /** Preview URL for `server-ready`. */
  urlFor?(port: number): string;
  post(pid: number, msg: KernelToWorker): void;
}

/** Routes listen/close and in-kernel HTTP between workers. */
export class HttpKernel {
  readonly ports: PortRegistry;
  /** Client pid waiting on a loopback `reqId`. */
  private readonly clients = new Map<string, number>();
  /** Service Worker proxy waiting on a `reqId` (S7.3). */
  private readonly external = new Map<string, (msg: KernelToSw) => void>();
  private readonly postTo: HttpKernelOptions['post'];

  constructor(opts: HttpKernelOptions) {
    this.ports = opts.ports ?? new PortRegistry({ ...(opts.urlFor ? { urlFor: opts.urlFor } : {}) });
    this.postTo = opts.post;
  }

  /** True when `msg` was an HTTP frame this kernel owns. */
  handle(pid: number, msg: Exclude<WorkerToKernel, { type: 'ready' }>): boolean {
    switch (msg.type) {
      case 'server-listen':
        this.listen(pid, msg.reqId, msg.port, msg.kind);
        return true;
      case 'server-close':
        this.ports.release(pid, msg.port);
        return true;
      case 'loopback-request':
        this.loopback(pid, msg);
        return true;
      case 'http-response-head':
        if (this.emitExternal(msg.reqId, { type: 'proxy-response-head', reqId: msg.reqId, status: msg.status, statusText: msg.statusText, headers: msg.headers })) return true;
        this.reply(msg.reqId, { type: 'loopback-head', reqId: msg.reqId, status: msg.status, statusText: msg.statusText, headers: msg.headers });
        return true;
      case 'http-response-chunk':
        if (this.emitExternal(msg.reqId, { type: 'proxy-response-chunk', reqId: msg.reqId, data: msg.data })) return true;
        this.reply(msg.reqId, { type: 'loopback-chunk', reqId: msg.reqId, data: msg.data });
        return true;
      case 'http-response-end':
        if (this.emitExternal(msg.reqId, { type: 'proxy-response-end', reqId: msg.reqId, ...(msg.error ? { error: msg.error } : {}) })) return true;
        this.reply(msg.reqId, { type: 'loopback-end', reqId: msg.reqId, ...(msg.error ? { error: msg.error } : {}) });
        this.clients.delete(msg.reqId);
        return true;
      default:
        return false;
    }
  }

  /** Process exit (11 §7 `releaseAll`). */
  releaseAll(pid: number): void {
    this.ports.releaseAll(pid);
    for (const [reqId, client] of [...this.clients]) {
      if (client === pid) this.clients.delete(reqId);
    }
  }

  private listen(pid: number, reqId: string, port: number, kind: PortKind): void {
    try {
      const assigned = this.ports.claim(pid, port, kind);
      this.postTo(pid, { type: 'server-listening', reqId, port: assigned });
    } catch (err) {
      this.postTo(pid, { type: 'server-listening', reqId, port, error: errorToJSON(err) });
    }
  }

  private loopback(pid: number, msg: Extract<WorkerToKernel, { type: 'loopback-request' }>): void {
    const owner = this.ports.owner(msg.port);
    if (owner === undefined) {
      this.postTo(pid, { type: 'loopback-head', reqId: msg.reqId, status: 502, statusText: 'Bad Gateway', headers: [['content-type', 'text/plain']] });
      this.postTo(pid, { type: 'loopback-end', reqId: msg.reqId });
      return;
    }
    this.clients.set(msg.reqId, pid);
    this.postTo(owner, {
      type: 'http-request',
      reqId: msg.reqId,
      port: msg.port,
      method: msg.method,
      url: msg.url,
      headers: msg.headers,
      ...(msg.body ? { body: msg.body } : {}),
    });
  }

  /**
   * Forwards a preview `proxy-request` to the worker that owns the port. Response frames come
   * back through {@link handle} and are handed to `send` as `proxy-response-*`.
   */
  forwardToOwner(
    ownerPid: number,
    req: { reqId: string; port: number; method: string; url: string; headers: [string, string][]; body?: Uint8Array },
    send: (msg: KernelToSw) => void,
  ): void {
    this.external.set(req.reqId, send);
    this.postTo(ownerPid, {
      type: 'http-request',
      reqId: req.reqId,
      port: req.port,
      method: req.method,
      url: req.url,
      headers: req.headers,
      ...(req.body ? { body: req.body } : {}),
    });
  }

  private emitExternal(reqId: string, msg: KernelToSw): boolean {
    const send = this.external.get(reqId);
    if (!send) return false;
    send(msg);
    if (msg.type === 'proxy-response-end') this.external.delete(reqId);
    return true;
  }

  /** Forwards one response frame to the client that opened `reqId`, if it is still here. */
  private reply(reqId: string, msg: KernelToWorker): void {
    const client = this.clients.get(reqId);
    if (client === undefined) return;
    this.postTo(client, msg);
  }
}
