/**
 * `RequestProxy` (11 §5.2, S7.3): the kernel end of the Service Worker `MessagePort`.
 *
 * A `proxy-request` is looked up in {@link PortRegistry}. Nobody listening → 502 HTML. Otherwise
 * the request is forwarded to the owning worker and `http-response-*` comes back as
 * `proxy-response-*`. The head must arrive within 30 s or the proxy answers 504.
 */
import { MAX_BODY_BYTES, MAX_INFLIGHT_PER_PORT, PROXY_HEAD_TIMEOUT_MS } from '../shared/constants';
import type { KernelToSw, SwToKernel } from '../shared/protocol';
import type { HttpKernel } from './http-kernel';

/** The port the Service Worker holds the other end of. */
export interface ProxyPort {
  postMessage(message: KernelToSw): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/** Options for {@link RequestProxy}. */
export interface RequestProxyOptions {
  /** Head wait. Tests pass a few milliseconds; production uses 30 s. */
  headTimeoutMs?: number;
}

const NOTHING = (port: number) =>
  `<!doctype html><meta charset="utf-8"><title>Nothing listening</title><p>Nothing is listening on port ${port}.</p>`;

/**
 * Bridges one tab's Service Worker port to guest `http.Server`s.
 */
export class RequestProxy {
  private readonly headTimeoutMs: number;
  private readonly inflight = new Map<number, number>();
  private readonly waiting: SwToKernel[] = [];
  private readonly headed = new Set<string>();

  constructor(
    private readonly http: HttpKernel,
    private readonly port: ProxyPort,
    opts: RequestProxyOptions = {},
  ) {
    this.headTimeoutMs = opts.headTimeoutMs ?? PROXY_HEAD_TIMEOUT_MS;
  }

  /** Starts reading `proxy-request` frames. */
  start(): void {
    this.port.onmessage = (event) => {
      const msg = event.data as SwToKernel | undefined;
      if (!msg || msg.type !== 'proxy-request') return;
      this.enqueue(msg);
    };
  }

  private enqueue(msg: Extract<SwToKernel, { type: 'proxy-request' }>): void {
    const active = this.inflight.get(msg.port) ?? 0;
    if (active >= MAX_INFLIGHT_PER_PORT) {
      this.waiting.push(msg);
      return;
    }
    this.inflight.set(msg.port, active + 1);
    this.dispatch(msg);
  }

  private dispatch(msg: Extract<SwToKernel, { type: 'proxy-request' }>): void {
    if (msg.body && msg.body.byteLength > MAX_BODY_BYTES) {
      this.finish(msg.port);
      this.send(msg.reqId, 413, 'Payload Too Large', [['content-type', 'text/plain']], new TextEncoder().encode('body exceeds 50 MiB'));
      return;
    }
    const owner = this.http.ports.owner(msg.port);
    if (owner === undefined) {
      this.finish(msg.port);
      this.send(msg.reqId, 502, 'Bad Gateway', [['content-type', 'text/html; charset=utf-8']], new TextEncoder().encode(NOTHING(msg.port)));
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.finish(msg.port);
    };
    const timer = setTimeout(() => {
      if (this.headed.has(msg.reqId)) return;
      this.headed.add(msg.reqId);
      done();
      this.send(msg.reqId, 504, 'Gateway Timeout', [['content-type', 'text/plain']], new TextEncoder().encode('no response head within 30s'));
    }, this.headTimeoutMs);
    this.http.forwardToOwner(
      owner,
      {
        reqId: msg.reqId,
        port: msg.port,
        method: msg.method,
        url: msg.url,
        headers: msg.headers,
        ...(msg.body ? { body: new Uint8Array(msg.body) } : {}),
      },
      (frame) => {
        if (settled) return;
        if (frame.type === 'proxy-response-head') {
          this.headed.add(msg.reqId);
          clearTimeout(timer);
        }
        if (frame.type === 'proxy-response-end') {
          this.headed.delete(msg.reqId);
          done();
        }
        this.port.postMessage(frame);
      },
    );
  }

  private finish(port: number): void {
    const next = (this.inflight.get(port) ?? 1) - 1;
    this.inflight.set(port, Math.max(0, next));
    const queued = this.waiting.findIndex((item) => item.type === 'proxy-request' && item.port === port);
    if (queued === -1) return;
    const [msg] = this.waiting.splice(queued, 1);
    if (msg?.type === 'proxy-request') this.enqueue(msg);
  }

  /** One complete answer: head, optional body chunk, end. */
  private send(reqId: string, status: number, statusText: string, headers: [string, string][], body?: Uint8Array): void {
    this.port.postMessage({ type: 'proxy-response-head', reqId, status, statusText, headers });
    if (body && body.byteLength > 0) this.port.postMessage({ type: 'proxy-response-chunk', reqId, data: body });
    this.port.postMessage({ type: 'proxy-response-end', reqId });
  }
}
