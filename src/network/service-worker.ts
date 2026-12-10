/**
 * Runtime Service Worker (11 §3–§5, S7.2, S7.3). Bundled to `__runtime_sw__.js`.
 *
 * Holds one MessagePort per instance. Path-mode fetches under `/__virtual__/{id}/{port}/`
 * (and later root-relative fetches from that client) become `proxy-request` frames. The relay
 * page and the worker script itself are never intercepted.
 */
import { SW_NEED_PORT_TIMEOUT_MS } from '../shared/constants';
import { ClientTracker, addIsolationHeaders, isRelayAsset, parseVirtual } from './client-tracker';
import { bridgeScript, injectBridgeTag } from './preview-bridge';
import type { KernelToSw, SwToKernel } from '../shared/protocol';

interface SwScope {
  skipWaiting(): void;
  clients: {
    claim(): Promise<void>;
    matchAll(opts: { type: 'window'; includeUncontrolled: boolean }): Promise<Array<{ postMessage(msg: unknown): void }>>;
  };
  addEventListener(type: string, listener: (event: SwEvent) => void): void;
}
interface SwEvent {
  waitUntil(p: Promise<unknown>): void;
  data?: unknown;
  source?: { postMessage(msg: unknown): void } | null;
  request: Request;
  clientId: string;
  resultingClientId: string;
  respondWith(p: Promise<Response>): void;
}
const scope = self as unknown as SwScope;
const ports = new Map<string, MessagePort>();
const hostOrigins = new Map<string, string>();
const tracker = new ClientTracker();
const pending = new Map<string, { resolve: (msg: KernelToSw) => void; reject: (err: Error) => void }>();

scope.addEventListener('install', () => {
  scope.skipWaiting();
});

scope.addEventListener('activate', (event) => {
  event.waitUntil(scope.clients.claim());
});

scope.addEventListener('message', (event) => {
  const data = event.data as { type?: string; instanceId?: string; port?: MessagePort; hostOrigin?: string } | null;
  if (!data) return;
  if (data.type === 'register-instance' && data.instanceId && data.port) {
    const port = data.port;
    if (data.hostOrigin) hostOrigins.set(data.instanceId, data.hostOrigin);
    port.onmessage = (frame: MessageEvent) => deliver(frame.data as KernelToSw);
    ports.set(data.instanceId, port);
    const ack = { type: 'registered', instanceId: data.instanceId, build: __NN_BUILD__ };
    port.postMessage(ack);
    event.source?.postMessage(ack);
    return;
  }
  if (data.type === 'keepalive') return;
});

scope.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname === '/__nn_bridge__.js') {
    const headers = new Headers({ 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    addIsolationHeaders(headers, false);
    event.respondWith(Promise.resolve(new Response(bridgeScript(url.searchParams.get('host') ?? ''), { headers })));
    return;
  }
  if (isRelayAsset(url.pathname)) return;
  const target = tracker.resolve({
    pathname: url.pathname,
    clientId: event.clientId,
    referrer: event.request.referrer,
    search: url.search,
  });
  if (!target) {
    if (event.request.mode === 'navigate' && url.searchParams.has('preview-session') === false && !parseVirtual(url.pathname)) {
      // Deep-linked SPA path without a live client or session → soft expire page (11 §4.2).
      // Only claim navigations that look like leftover guest routes (not the relay shell).
      if (url.pathname !== '/' && !url.pathname.startsWith('/__')) {
        event.respondWith(Promise.resolve(html(410, 'Preview session expired')));
      }
    }
    return;
  }
  if (event.request.mode === 'navigate' && event.resultingClientId) {
    tracker.note(event.resultingClientId, target);
  }
  event.respondWith(proxy(event, target));
});

function deliver(msg: KernelToSw): void {
  const wait = pending.get(msg.reqId);
  if (!wait) return;
  if (msg.type === 'proxy-response-end') pending.delete(msg.reqId);
  wait.resolve(msg);
}

async function instancePort(instanceId: string): Promise<MessagePort | undefined> {
  const existing = ports.get(instanceId);
  if (existing) return existing;
  const clients = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) client.postMessage({ type: 'need-port', instanceId });
  const started = Date.now();
  while (Date.now() - started < SW_NEED_PORT_TIMEOUT_MS) {
    const found = ports.get(instanceId);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
}

async function proxy(event: SwEvent, target: { instanceId: string; port: number; path: string }): Promise<Response> {
  const port = await instancePort(target.instanceId);
  if (!port) {
    return html(503, 'Preview disconnected — reload preview');
  }
  const reqId = crypto.randomUUID();
  let body: ArrayBuffer | undefined;
  if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
    body = await event.request.arrayBuffer();
  }
  const headers: [string, string][] = [];
  event.request.headers.forEach((value, key) => headers.push([key, value]));
  const request: SwToKernel = {
    type: 'proxy-request',
    reqId,
    port: target.port,
    method: event.request.method,
    url: target.path,
    headers,
    ...(body ? { body } : {}),
  };

  const frames: KernelToSw[] = [];
  let waiting: ((msg: KernelToSw) => void) | undefined;
  const push = (msg: KernelToSw) => {
    if (waiting) {
      const resume = waiting;
      waiting = undefined;
      resume(msg);
    } else frames.push(msg);
  };
  const next = (): Promise<KernelToSw> => {
    const queued = frames.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      waiting = resolve;
    });
  };
  pending.set(reqId, { resolve: push, reject: () => undefined });
  port.postMessage(request, body ? [body] : []);

  const head = await next();
  if (head.type !== 'proxy-response-head') return html(502, 'no response head');

  const out = new Headers(head.headers);
  const document = (out.get('content-type') ?? '').includes('text/html');
  addIsolationHeaders(out, document);
  if (document) {
    out.delete('content-length');
    out.delete('content-encoding');
  }
  const bridgeHost = hostOrigins.get(target.instanceId) ?? '';
  let carried = '';
  let injected = !document;
  const decode = new TextDecoder();
  const encode = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const msg = await next();
      if (msg.type === 'proxy-response-chunk') {
        if (injected) {
          controller.enqueue(msg.data);
          return;
        }
        carried += decode.decode(msg.data, { stream: true });
        if (carried.toLowerCase().includes('</head>') || carried.length > 8192) {
          controller.enqueue(encode.encode(injectBridgeTag(carried, bridgeHost)));
          injected = true;
          carried = '';
        }
        return;
      }
      if (msg.type === 'proxy-response-end') {
        if (!injected && carried) controller.enqueue(encode.encode(injectBridgeTag(carried, bridgeHost)));
        pending.delete(reqId);
        if (msg.error) controller.error(new Error(msg.error.message));
        else controller.close();
      }
    },
  });
  return new Response(stream, { status: head.status, statusText: head.statusText, headers: out });
}

function html(status: number, text: string): Response {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
  addIsolationHeaders(headers, true);
  return new Response(text, { status, headers });
}
