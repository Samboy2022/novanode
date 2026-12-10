/**
 * `node:http` (10 §5, S7.1).
 *
 * `listen` does not bind a socket. It posts `server-listen`; the kernel's {@link PortRegistry}
 * answers `server-listening`. Requests arrive as `http-request`. `http.get` to loopback posts
 * `loopback-request` and reads `loopback-*` frames, so two guest processes talk without a Service
 * Worker. Remote `http.request` uses the browser's `fetch` (egress, 11 §8).
 */
import { EventEmitter } from 'events';
import { Readable } from 'readable-stream';
import { errorFromJSON } from '../../shared/errors';
import { CHUNK_BYTES } from '../../shared/constants';
import type { NovaErrorJSON } from '../../shared/protocol';

/** What `http` needs from the worker: a way to post, and the router for kernel frames. */
export interface HttpHost {
  /** The live `process` object (`PolyfillHost.process`). */
  process: { pid: number };
  post?(msg: unknown): void;
  httpRegistry?: HttpRegistry;
}

/** One pending `listen`, server, or client request. */
interface ListenWait {
  ok(port: number): void;
  fail(error: Error): void;
}

interface ClientWait {
  head(status: number, statusText: string, headers: [string, string][]): void;
  chunk(data: Uint8Array): void;
  end(error?: NovaErrorJSON): void;
}

/**
 * Routes kernel HTTP frames to the `Server` or `ClientRequest` that asked for them.
 * One per worker, owned by `WorkerKernel` so `dispatch` can reach it.
 */
export class HttpRegistry {
  private readonly listens = new Map<string, ListenWait>();
  private readonly servers = new Map<number, HttpServer>();
  private readonly clients = new Map<string, ClientWait>();

  private readonly sockets = new Map<string, EventEmitter>();

  /** Forget servers from the previous process (pooled workers are reused). */
  clear(): void {
    this.listens.clear();
    this.servers.clear();
    this.clients.clear();
    this.sockets.clear();
  }

  beginListen(reqId: string, wait: ListenWait): void {
    this.listens.set(reqId, wait);
  }

  /** `server-listening`. */
  listening(reqId: string, port: number, error?: NovaErrorJSON): void {
    const wait = this.listens.get(reqId);
    this.listens.delete(reqId);
    if (!wait) return;
    if (error) wait.fail(errorFromJSON(error));
    else wait.ok(port);
  }

  track(port: number, server: HttpServer): void {
    this.servers.set(port, server);
  }

  untrack(port: number): void {
    this.servers.delete(port);
  }

  /** `http-request` for a server this process owns. */
  request(msg: { reqId: string; port: number; method: string; url: string; headers: [string, string][]; body?: Uint8Array }): void {
    this.servers.get(msg.port)?.accept(msg);
  }

  beginClient(reqId: string, wait: ClientWait): void {
    this.clients.set(reqId, wait);
  }

  head(reqId: string, status: number, statusText: string, headers: [string, string][]): void {
    this.clients.get(reqId)?.head(status, statusText, headers);
  }

  chunk(reqId: string, data: Uint8Array): void {
    this.clients.get(reqId)?.chunk(data);
  }

  end(reqId: string, error?: NovaErrorJSON): void {
    const client = this.clients.get(reqId);
    this.clients.delete(reqId);
    client?.end(error);
  }

  /**
   * `ws-open`: emit `upgrade` with a socket whose `write` posts `ws-send` (S7.5).
   * The guest's `ws` server uses that socket unchanged.
   */
  open(msg: { connId: string; port: number; url: string; headers: [string, string][] }, pid: number, post: (frame: unknown) => void): void {
    const server = this.servers.get(msg.port);
    if (!server) return;
    const socket = new EventEmitter();
    this.sockets.set(msg.connId, socket);
    const send = (data: string | Uint8Array) => post({ type: 'ws-send', pid, connId: msg.connId, data });
    Object.assign(socket, {
      write: send,
      end: (data?: string | Uint8Array) => {
        if (data !== undefined) send(data);
        post({ type: 'ws-close', pid, connId: msg.connId, code: 1000, reason: '' });
      },
    });
    const req = new IncomingMessage({ method: 'GET', url: msg.url, headers: msg.headers, finished: true });
    server.emit('upgrade', req, socket, new Uint8Array());
    post({ type: 'ws-accept', pid, connId: msg.connId });
  }

  message(connId: string, data: string | Uint8Array): void {
    this.sockets.get(connId)?.emit('data', data);
  }

  closeSocket(connId: string, code: number, reason: string): void {
    const socket = this.sockets.get(connId);
    this.sockets.delete(connId);
    socket?.emit('close', code, reason);
  }
}

/** Fake `net.Socket` attached to every message (10 §5.1). */
function fakeSocket(encrypted: boolean): Record<string, unknown> {
  return { remoteAddress: '127.0.0.1', remotePort: 0, localAddress: '127.0.0.1', encrypted };
}

/** `http.IncomingMessage`. */
export class IncomingMessage extends Readable {
  readonly httpVersion = '1.1';
  statusCode = 0;
  statusMessage = '';
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly rawHeaders: string[];
  readonly socket: Record<string, unknown>;
  constructor(init: { method: string; url: string; headers: [string, string][]; body?: Uint8Array; encrypted?: boolean; finished?: boolean }) {
    super();
    this.method = init.method;
    this.url = init.url;
    this.rawHeaders = init.headers.flatMap(([k, v]) => [k, v]);
    const headers: Record<string, string> = {};
    for (const [key, value] of init.headers) {
      const name = key.toLowerCase();
      headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
    }
    this.headers = headers;
    this.socket = fakeSocket(init.encrypted === true);
    // `finished` means the whole body is already here (a server request). A client response
    // leaves it open so later `loopback-chunk` frames can `push`.
    if (init.finished) {
      if (init.body && init.body.byteLength > 0) this.push(init.body);
      this.push(null);
    }
  }
  _read(): void {
    // The body was pushed in the constructor. Further reads see EOF.
  }
}

const STATUS_TEXT: Record<number, string> = { 200: 'OK', 201: 'Created', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 500: 'Internal Server Error', 502: 'Bad Gateway' };

/** `http.ServerResponse`. */
export class ServerResponse extends EventEmitter {
  statusCode = 200;
  statusMessage = '';
  headersSent = false;
  writableEnded = false;
  readonly req: IncomingMessage;
  private readonly headers = new Map<string, string>();
  private readonly send: (kind: 'head' | 'chunk' | 'end', data?: Uint8Array, headers?: [string, string][]) => void;

  constructor(req: IncomingMessage, send: ServerResponse['send']) {
    super();
    this.req = req;
    this.send = send;
  }

  setHeader(name: string, value: string | number | readonly string[]): void {
    this.headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
  }
  getHeader(name: string): string | undefined {
    return this.headers.get(name.toLowerCase());
  }
  getHeaders(): Record<string, string> {
    return Object.fromEntries(this.headers);
  }
  removeHeader(name: string): void {
    this.headers.delete(name.toLowerCase());
  }
  writeHead(status: number, statusText?: string | Record<string, string | number>, headers?: Record<string, string | number>): this {
    this.statusCode = status;
    if (typeof statusText === 'string') this.statusMessage = statusText;
    const extra = typeof statusText === 'object' && statusText !== null ? statusText : headers;
    if (extra) for (const [k, v] of Object.entries(extra)) this.setHeader(k, v);
    this.flushHeaders();
    return this;
  }
  flushHeaders(): void {
    if (this.headersSent) return;
    this.headersSent = true;
    const text = this.statusMessage || STATUS_TEXT[this.statusCode] || 'OK';
    this.statusMessage = text;
    this.send('head', undefined, [...this.headers]);
  }
  write(chunk: string | Uint8Array): boolean {
    if (this.writableEnded) return false;
    this.flushHeaders();
    const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
    for (let at = 0; at < bytes.byteLength; at += CHUNK_BYTES) {
      this.send('chunk', bytes.subarray(at, Math.min(at + CHUNK_BYTES, bytes.byteLength)));
    }
    return true;
  }
  end(chunk?: string | Uint8Array): this {
    if (chunk !== undefined && chunk !== '') this.write(chunk);
    if (this.writableEnded) return this;
    this.flushHeaders();
    this.writableEnded = true;
    this.send('end');
    this.emit('finish');
    this.emit('close');
    return this;
  }
}

/** A server returned by `http.createServer`. */
export class HttpServer extends EventEmitter {
  listening = false;
  encrypted = false;
  private port = 0;
  private readonly keepAlive: { unref?: () => void } | undefined;
  private closed = false;

  constructor(
    private readonly host: HttpHost,
    private readonly registry: HttpRegistry,
    private readonly kind: 'http' | 'net',
    private readonly handler?: (req: IncomingMessage, res: ServerResponse) => void,
  ) {
    super();
    const timer = globalThis.setInterval(() => undefined, 2_147_483_647);
    this.keepAlive = timer as { unref?: () => void };
    // Unref until `listen` succeeds, so creating a server does not pin the process.
    this.keepAlive.unref?.();
  }

  listen(port?: number, host?: string | (() => void), cb?: () => void): this {
    let listenPort = 0;
    let listenHost = '::';
    let callback = cb;
    if (typeof port === 'function') callback = port as unknown as () => void;
    else if (typeof port === 'number') listenPort = port;
    if (typeof host === 'function') callback = host;
    else if (typeof host === 'string') listenHost = host;
    const reqId = `srv-${Math.random().toString(36).slice(2)}`;
    // Pin the process while the listen RPC is in flight (Node keeps the handle pending).
    (this.keepAlive as { ref?: () => void } | undefined)?.ref?.();
    this.registry.beginListen(reqId, {
      ok: (assigned) => {
        this.port = assigned;
        this.listening = true;
        this.registry.track(assigned, this);
        this.emit('listening');
        callback?.();
      },
      fail: (error) => {
        this.keepAlive?.unref?.();
        this.emit('error', error);
      },
    });
    this.host.post?.({ type: 'server-listen', pid: this.host.process.pid, port: listenPort, host: listenHost, kind: this.kind, reqId });
    return this;
  }

  address(): { address: string; family: string; port: number } | null {
    return this.listening ? { address: '::', family: 'IPv6', port: this.port } : null;
  }

  close(cb?: (err?: Error) => void): this {
    if (this.closed) {
      cb?.();
      return this;
    }
    this.closed = true;
    this.listening = false;
    if (this.port) {
      this.registry.untrack(this.port);
      this.host.post?.({ type: 'server-close', pid: this.host.process.pid, port: this.port });
    }
    globalThis.clearInterval(this.keepAlive as unknown as ReturnType<typeof setInterval>);
    this.emit('close');
    cb?.();
    return this;
  }

  /** Kernel delivered a request for this server's port. */
  accept(msg: { reqId: string; method: string; url: string; headers: [string, string][]; body?: Uint8Array }): void {
    const req = new IncomingMessage({ ...msg, encrypted: this.encrypted, finished: true });
    const res = new ServerResponse(req, (kind, data, headers) => {
      if (kind === 'head') {
        this.host.post?.({
          type: 'http-response-head',
          pid: this.host.process.pid,
          reqId: msg.reqId,
          status: res.statusCode,
          statusText: res.statusMessage,
          headers: headers ?? [],
        });
      } else if (kind === 'chunk' && data) {
        this.host.post?.({ type: 'http-response-chunk', pid: this.host.process.pid, reqId: msg.reqId, data });
      } else if (kind === 'end') {
        this.host.post?.({ type: 'http-response-end', pid: this.host.process.pid, reqId: msg.reqId });
      }
    });
    if (this.handler) this.handler(req, res);
    else this.emit('request', req, res);
  }
}

/** `http.ClientRequest` for loopback. Remote hosts go through `fetch` in {@link createHttpBuiltin}. */
class ClientRequest extends EventEmitter {
  constructor(
    private readonly host: HttpHost,
    private readonly registry: HttpRegistry,
    private readonly target: { port: number; method: string; url: string; headers: [string, string][] },
  ) {
    super();
  }

  end(chunk?: string | Uint8Array): void {
    const body = chunk === undefined ? undefined : typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
    const reqId = `req-${Math.random().toString(36).slice(2)}`;
    let message: IncomingMessage | undefined;
    this.registry.beginClient(reqId, {
      head: (status, statusText, headers) => {
        message = new IncomingMessage({ method: this.target.method, url: this.target.url, headers, encrypted: false });
        message.statusCode = status;
        message.statusMessage = statusText;
        this.emit('response', message);
      },
      chunk: (data) => message?.push(data),
      end: (error) => {
        if (error) this.emit('error', errorFromJSON(error));
        message?.push(null);
      },
    });
    this.host.post?.({
      type: 'loopback-request',
      pid: this.host.process.pid,
      reqId,
      port: this.target.port,
      method: this.target.method,
      url: this.target.url,
      headers: this.target.headers,
      ...(body ? { body } : {}),
    });
  }
}

/** Parses `http://127.0.0.1:3000/path` or an options object into a loopback target. */
function asTarget(input: string | Record<string, unknown>, methodDefault: string): { port: number; method: string; url: string; headers: [string, string][]; loopback: boolean; href: string } | null {
  if (typeof input === 'string') {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      return null;
    }
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
    return {
      port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
      method: methodDefault,
      url: `${url.pathname}${url.search}`,
      headers: [],
      loopback,
      href: url.href,
    };
  }
  const host = String(input.hostname ?? input.host ?? 'localhost');
  const port = Number(input.port ?? 80);
  const loopback = host === 'localhost' || host === '127.0.0.1' || host.startsWith('127.0.0.1:');
  const path = String(input.path ?? input.pathname ?? '/');
  return { port, method: String(input.method ?? methodDefault), url: path, headers: [], loopback, href: `http://${host}:${port}${path}` };
}

/** Builds `node:http`. `encrypted` marks sockets created by `https`. */
export function createHttpBuiltin(host: HttpHost, encrypted = false): Record<string, unknown> {
  const registry = host.httpRegistry ?? new HttpRegistry();
  const createServer = (first?: unknown, second?: unknown): HttpServer => {
    // `https.createServer(opts, handler)` passes the certificate bag first. `http` passes the handler.
    const handler = (typeof first === 'function' ? first : typeof second === 'function' ? second : undefined) as
      | ((req: IncomingMessage, res: ServerResponse) => void)
      | undefined;
    const server = new HttpServer(host, registry, 'http', handler);
    server.encrypted = encrypted;
    return server;
  };

  const request = (input: string | Record<string, unknown>, options?: Record<string, unknown> | ((res: IncomingMessage) => void), cb?: (res: IncomingMessage) => void): EventEmitter => {
    const opts = typeof options === 'function' ? {} : (options ?? {});
    const callback = typeof options === 'function' ? options : cb;
    const target = asTarget(typeof input === 'string' ? input : { ...input, ...opts }, 'GET');
    const emitter = new EventEmitter();
    if (!target) {
      queueMicrotask(() => emitter.emit('error', new TypeError('Invalid URL')));
      return emitter;
    }
    if (!target.loopback) {
      // Remote: one-shot fetch. Streaming upload is the browser body. (11 §8)
      const client = new EventEmitter();
      void fetch(target.href, { method: target.method, credentials: 'omit', mode: 'cors' })
        .then(async (res) => {
          const bytes = new Uint8Array(await res.arrayBuffer());
          const headers: [string, string][] = [];
          res.headers.forEach((value, key) => headers.push([key, value]));
          const msg = new IncomingMessage({ method: target.method, url: target.url, headers, body: bytes });
          (msg as IncomingMessage & { statusCode: number }).statusCode = res.status;
          client.emit('response', msg);
          callback?.(msg);
        })
        .catch((err: unknown) => client.emit('error', err));
      return client;
    }
    const client = new ClientRequest(host, registry, target);
    if (callback) client.on('response', (res) => callback(res as IncomingMessage));
    return client;
  };

  const get = (input: string | Record<string, unknown>, options?: Record<string, unknown> | ((res: IncomingMessage) => void), cb?: (res: IncomingMessage) => void): EventEmitter => {
    const client = request(input, options, cb);
    (client as { end?: () => void }).end?.();
    return client;
  };

  return {
    createServer,
    request,
    get,
    Agent: class Agent {},
    Server: HttpServer,
    IncomingMessage,
    ServerResponse,
    STATUS_CODES: STATUS_TEXT,
    METHODS: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    maxHeaderSize: 16 * 1024,
  };
}
