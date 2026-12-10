/**
 * M3 page: boot a runtime, run `server.js`, and point an iframe at the preview URL.
 */
import { Runtime } from '../../src/index';

declare const __NN_PREVIEW_ORIGIN__: string;

const server = [
  "const http = require('node:http');",
  'const server = http.createServer((req, res) => {',
  "  res.setHeader('content-type', 'text/html; charset=utf-8');",
  "  res.end('<!doctype html><head></head><body>Hello World</body>');",
  '});',
  "server.on('upgrade', (req, socket) => {",
  "  socket.on('data', (chunk) => socket.write(chunk));",
  '});',
  "server.listen(3000, () => console.log('listening'));",
].join('\n');

const status = document.getElementById('status');
const frame = document.getElementById('preview') as HTMLIFrameElement;

Runtime.boot({
  instanceId: 'demo',
  previewOrigin: __NN_PREVIEW_ORIGIN__,
  previewMode: 'path',
  workerUrl: '/__worker__.js',
  poolSize: 2,
  files: { '/project/server.js': server },
})
  .then(async (runtime) => {
    (window as unknown as { __nn?: Runtime }).__nn = runtime;
    const listening = new Promise<number>((resolve) => {
      runtime.on('server-ready', (event) => resolve(event.port));
    });
    runtime.on('process-exit', (event) => {
      if (status) status.textContent += `\nexit ${event.code} ${event.signal ?? ''}`;
    });
    const proc = await runtime.spawn('node', ['/project/server.js']);
    const reader = proc.output.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      let log = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) log += decoder.decode(value);
        if (status && document.body.dataset.state !== 'ready') status.textContent = log.slice(-800) + (status.textContent?.includes('exit') ? '' : '');
      }
    })();
    const port = await listening;
    const url = runtime.previewUrl(port, '/');
    frame.src = url;
    if (status) status.textContent = url;
    document.body.dataset.preview = url;
    document.body.dataset.state = runtime.state;
  })
  .catch((err: unknown) => {
    if (status) status.textContent = err instanceof Error ? err.message : String(err);
    document.body.dataset.state = 'failed';
  });
