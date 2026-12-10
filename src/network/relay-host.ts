/**
 * Kernel side of the relay handshake (11 §3.1, S7.2).
 *
 * Creates the hidden iframe on the preview origin, waits for `relay-ready`, and transfers a
 * `MessagePort` with `attach`. A build mismatch asks the relay to update and reload. `need-port`
 * (the Service Worker forgot the port after a restart) opens a fresh channel.
 */
import { buildMismatch } from './relay-core';

/** What {@link RelayHost} needs from the page. */
export interface RelayDom {
  document: Document;
  hostOrigin: string;
  /** `window` that receives `relay-ready` / `need-port`. */
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

/** Options for {@link RelayHost}. */
export interface RelayHostOptions extends RelayDom {
  previewOrigin: string;
  instanceId: string;
  /** This build. A different `relay-ready.build` triggers `reload`. */
  build: string;
}

/** One tab's relay iframe and the port the Service Worker holds the other end of. */
export class RelayHost {
  private iframe: HTMLIFrameElement | undefined;
  private port: MessagePort | undefined;
  private readonly onMessage: (event: MessageEvent) => void;

  constructor(private readonly opts: RelayHostOptions) {
    this.onMessage = (event) => {
      if (event.origin !== opts.previewOrigin) return;
      const data = event.data as { type?: string; build?: string; instanceId?: string } | null;
      if (data?.type === 'need-port' && data.instanceId === opts.instanceId) this.attach();
    };
  }

  /**
   * Inserts the iframe and resolves with the kernel's port once the Service Worker has
   * acknowledged `register-instance`.
   */
  start(): Promise<MessagePort> {
    const src = `${this.opts.previewOrigin.replace(/\/$/, '')}/__nn_relay__.html?v=${this.opts.build}#${encodeURIComponent(this.opts.hostOrigin)}`;
    const iframe = this.opts.document.createElement('iframe');
    iframe.src = src;
    iframe.hidden = true;
    iframe.setAttribute('aria-hidden', 'true');
    this.opts.document.body.appendChild(iframe);
    this.iframe = iframe;
    this.opts.addEventListener('message', this.onMessage);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('relay-ready timed out')), 10_000);
      const onReady = (event: MessageEvent) => {
        if (event.origin !== this.opts.previewOrigin) return;
        const data = event.data as { type?: string; build?: string } | null;
        if (data?.type !== 'relay-ready' || !data.build) return;
        clearTimeout(timer);
        this.opts.removeEventListener('message', onReady);
        if (buildMismatch(data.build, this.opts.build)) {
          iframe.contentWindow?.postMessage({ type: 'reload' }, this.opts.previewOrigin);
          reject(new Error(`relay build ${data.build} does not match kernel ${this.opts.build}`));
          return;
        }
        const port = this.attach();
        const ack = setTimeout(() => reject(new Error('register-instance timed out')), 2_000);
        port.onmessage = (frame: MessageEvent) => {
          const msg = frame.data as { type?: string } | null;
          if (msg?.type !== 'registered') return;
          clearTimeout(ack);
          resolve(port);
        };
      };
      this.opts.addEventListener('message', onReady);
    });
  }

  /** Transfers a new port. Used for the first attach and after `need-port`. */
  attach(): MessagePort {
    const channel = new MessageChannel();
    this.port = channel.port1;
    this.iframe?.contentWindow?.postMessage(
      { type: 'attach', instanceId: this.opts.instanceId, hostOrigin: this.opts.hostOrigin, port: channel.port2 },
      this.opts.previewOrigin,
      [channel.port2],
    );
    return channel.port1;
  }

  /** Removes the iframe. The port is closed. */
  dispose(): void {
    this.opts.removeEventListener('message', this.onMessage);
    this.port?.close();
    this.iframe?.remove();
    this.iframe = undefined;
  }
}
