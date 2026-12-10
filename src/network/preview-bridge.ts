/**
 * Preview bridge script (11 §5.4, S7.6). The Service Worker serves this string at
 * `/__nn_bridge__.js` and inserts a `<script src>` before `</head>`.
 *
 * It forwards console and errors to the host, patches history, and replaces `WebSocket`
 * for the preview origin with a virtual socket that talks to the kernel over a MessagePort.
 */
export function bridgeScript(hostOrigin: string): string {
  return `(() => {
  const host = ${JSON.stringify(hostOrigin)};
  const tag = 'novanode-preview';
  const send = (msg) => parent.postMessage(Object.assign({ source: tag }, msg), host);
  const VIRTUAL = /^\\/__virtual__\\/([^/]+)\\/(\\d+)(\\/.*)?$/;
  const match = VIRTUAL.exec(location.pathname);
  if (match) {
    const stripped = match[3] && match[3].length ? match[3] : '/';
    try { sessionStorage.setItem('novanode-preview-session', match[1] + ':' + match[2]); } catch (_) {}
    history.replaceState(null, '', stripped + location.search + location.hash);
  }
  addEventListener('beforeunload', () => {
    try {
      const session = sessionStorage.getItem('novanode-preview-session');
      if (!session) return;
      const url = new URL(location.href);
      if (url.searchParams.has('preview-session')) return;
      url.searchParams.set('preview-session', session);
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    } catch (_) {}
  });
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => { orig(...args); send({ type: 'preview-console', level, args: args.map(String) }); };
  }
  addEventListener('error', (e) => send({ type: 'preview-error', kind: 'error', message: e.message, stack: e.error && e.error.stack, file: e.filename, line: e.lineno, column: e.colno }));
  addEventListener('unhandledrejection', (e) => send({ type: 'preview-error', kind: 'unhandledrejection', message: String(e.reason) }));
  const push = history.pushState.bind(history);
  history.pushState = function () { const r = push.apply(history, arguments); send({ type: 'preview-navigate', url: location.href }); return r; };
  addEventListener('popstate', () => send({ type: 'preview-navigate', url: location.href }));
  addEventListener('message', (e) => { if (e.origin === host && e.data && e.data.type === 'ping') send({ type: 'pong', nonce: e.data.nonce }); });
  const Native = WebSocket;
  const sockets = new Map();
  let port;
  let portReady = null;
  function channel() {
    if (port) return portReady || Promise.resolve(port);
    const ch = new MessageChannel();
    port = ch.port1;
    portReady = new Promise((resolve) => {
      port.onmessage = (e) => {
        if (e.data && e.data.type === 'ws-port-ack') { resolve(port); return; }
        const sock = sockets.get(e.data && e.data.connId);
        if (!sock || !e.data) return;
        if (e.data.type === 'ws-message') sock.dispatchEvent(new MessageEvent('message', { data: e.data.data }));
        if (e.data.type === 'ws-close') { sock.readyState = 3; sock.dispatchEvent(new CloseEvent('close', { code: e.data.code, reason: e.data.reason })); }
      };
      parent.postMessage({ source: tag, type: 'ws-port' }, host, [ch.port2]);
    });
    return portReady;
  }
  function Virtual(url) {
    const sock = new EventTarget();
    sock.url = String(url);
    sock.readyState = 0;
    sock.binaryType = 'blob';
    const connId = crypto.randomUUID();
    sockets.set(connId, sock);
    sock.send = (data) => { void channel().then((p) => p.postMessage({ type: 'ws-send', connId, data })); };
    sock.close = (code, reason) => { void channel().then((p) => p.postMessage({ type: 'ws-close', connId, code: code || 1000, reason: reason || '' })); };
    sock.addEventListener = EventTarget.prototype.addEventListener.bind(sock);
    sock.removeEventListener = EventTarget.prototype.removeEventListener.bind(sock);
    void channel().then((p) => {
      sock.readyState = 1;
      sock.dispatchEvent(new Event('open'));
      p.postMessage({ type: 'ws-open', connId, url: sock.url });
    });
    return sock;
  }
  window.WebSocket = function (url, protocols) {
    let parsed;
    try { parsed = new URL(url, location.href); } catch { return new Native(url, protocols); }
    const local = parsed.host === location.host || parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (!local) return new Native(url, protocols);
    // After path-mode replaceState the page host is the preview origin; rewrite to the virtual
    // listen port stored in sessionStorage so the kernel can find the owner (11 §4.2 / §6).
    try {
      const session = sessionStorage.getItem('novanode-preview-session');
      if (session && !VIRTUAL.test(parsed.pathname)) {
        const cut = session.lastIndexOf(':');
        if (cut > 0) {
          const id = session.slice(0, cut);
          const listen = session.slice(cut + 1);
          parsed = new URL('/__virtual__/' + encodeURIComponent(id) + '/' + listen + parsed.pathname + parsed.search, location.origin);
        }
      }
    } catch (_) {}
    return new Virtual(parsed.href);
  };
})();`;
}

/** Inserts the bridge tag before `</head>`, or at the start when there is no head. */
export function injectBridgeTag(html: string, hostOrigin: string): string {
  const tag = `<script src="/__nn_bridge__.js?host=${encodeURIComponent(hostOrigin)}"></script>`;
  const at = html.toLowerCase().indexOf('</head>');
  if (at >= 0) return html.slice(0, at) + tag + html.slice(at);
  return tag + html;
}

/** `[novanode] ➜  Preview: url`, dim unless `NO_COLOR` is set (P7.T7). */
export function formatPreviewLine(url: string, env: { NO_COLOR?: string; FORCE_COLOR?: string } = {}): string {
  const noColor = env.NO_COLOR !== undefined && env.NO_COLOR !== '';
  const force = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '' && env.FORCE_COLOR !== '0';
  const tag = !noColor || force ? '\u001b[2m[novanode]\u001b[22m' : '[novanode]';
  return `${tag} ➜  Preview: ${url}\n`;
}
