/**
 * `WebSocketBridge` (11 §6, S7.5). The preview page's virtual `WebSocket` posts frames on a
 * MessagePort. This maps them to `ws-open` / `ws-message` on the worker that owns the port, and
 * copies `ws-send` / `ws-close` back.
 */
import { parseVirtual } from './client-tracker';
import type { KernelToWorker, WorkerToKernel } from '../shared/protocol';

/** How the bridge reaches a guest process. */
export interface WsBridgeHost {
  owner(port: number): number | undefined;
  post(pid: number, msg: KernelToWorker): void;
}

/** One preview MessagePort's worth of virtual sockets. */
export class WebSocketBridge {
  private preview: MessagePort | undefined;
  private readonly owners = new Map<string, number>();

  constructor(private readonly host: WsBridgeHost) {}

  /** The port transferred by the preview bridge on first `new WebSocket`. */
  attach(port: MessagePort): void {
    this.preview = port;
    port.start?.();
    port.onmessage = (event: MessageEvent) => this.fromPreview(event.data as { type?: string; connId?: string; url?: string; data?: string | Uint8Array; code?: number; reason?: string });
    // Ack so the preview waits until this end is listening before posting ws-open.
    port.postMessage({ type: 'ws-port-ack' });
  }

  /** Worker → preview. */
  fromWorker(msg: WorkerToKernel): void {
    if (!this.preview) return;
    if (msg.type === 'ws-send') this.preview.postMessage({ type: 'ws-message', connId: msg.connId, data: msg.data });
    if (msg.type === 'ws-close') this.preview.postMessage({ type: 'ws-close', connId: msg.connId, code: msg.code, reason: msg.reason });
  }

  private fromPreview(data: { type?: string; connId?: string; url?: string; data?: string | Uint8Array; code?: number; reason?: string }): void {
    if (!data.connId) return;
    if (data.type === 'ws-open' && data.url) {
      let listenPort = 80;
      let path = '/';
      try {
        const url = new URL(data.url);
        const virtual = parseVirtual(url.pathname);
        listenPort = virtual?.port ?? (Number(url.port) || (url.protocol === 'wss:' ? 443 : 80));
        path = virtual?.path ?? `${url.pathname}${url.search}`;
      } catch {
        this.preview?.postMessage({ type: 'ws-close', connId: data.connId, code: 1006, reason: 'bad url' });
        return;
      }
      const owner = this.host.owner(listenPort);
      if (owner === undefined) {
        this.preview?.postMessage({ type: 'ws-close', connId: data.connId, code: 1006, reason: `nothing listening on ${listenPort}` });
        return;
      }
      this.owners.set(data.connId, owner);
      this.host.post(owner, { type: 'ws-open', connId: data.connId, port: listenPort, url: path, headers: [['upgrade', 'websocket']], protocols: [] });
      return;
    }
    const owner = this.owners.get(data.connId);
    if (owner === undefined) return;
    if (data.type === 'ws-send') this.host.post(owner, { type: 'ws-message', connId: data.connId, data: data.data ?? '' });
    if (data.type === 'ws-close') this.host.post(owner, { type: 'ws-close', connId: data.connId, code: data.code ?? 1000, reason: data.reason ?? '' });
  }
}
