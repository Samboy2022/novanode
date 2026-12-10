/**
 * WebSocket echo via VirtualWebSocket (S7.5). Host boots a server that upgrades; the preview
 * page opens `ws://` to the same origin and echoes a text frame.
 */
import { Runtime } from '../../src/index';

declare const __NN_PREVIEW_ORIGIN__: string;

const page = `<!doctype html><head></head><body><pre id="out">waiting</pre><script>
const out = document.getElementById('out');
const ws = new WebSocket((location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/echo');
ws.addEventListener('open', () => { ws.send('ping'); });
ws.addEventListener('message', (e) => {
  out.textContent = String(e.data);
  document.body.dataset.echo = String(e.data);
  ws.close(4000, 'done');
});
ws.addEventListener('close', (e) => { document.body.dataset.close = e.code + ':' + e.reason; });
</script></body>`;

const server = `
const http = require('node:http');
const page = ${JSON.stringify(page)};
const server = http.createServer((_req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(page);
});
server.on('upgrade', (_req, socket) => {
  socket.on('data', (chunk) => socket.write(chunk));
});
server.listen(3000);
`;

const status = document.getElementById('status');
const frame = document.getElementById('preview') as HTMLIFrameElement;

Runtime.boot({
  instanceId: 'ws-demo',
  previewOrigin: __NN_PREVIEW_ORIGIN__,
  previewMode: 'path',
  workerUrl: '/__worker__.js',
  poolSize: 2,
  files: { '/project/server.js': server },
})
  .then(async (runtime) => {
    const listening = new Promise<number>((resolve) => {
      runtime.on('server-ready', (event) => resolve(event.port));
    });
    await runtime.spawn('node', ['/project/server.js']);
    const port = await listening;
    frame.src = runtime.previewUrl(port, '/');
    if (status) status.textContent = frame.src;
    document.body.dataset.state = runtime.state;
  })
  .catch((err: unknown) => {
    if (status) status.textContent = err instanceof Error ? err.message : String(err);
    document.body.dataset.state = 'failed';
  });
