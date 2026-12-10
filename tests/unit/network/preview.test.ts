import { describe, expect, it } from 'vitest';
import { ClientTracker, addIsolationHeaders, parsePreviewSession, parseVirtual } from '../../../src/network/client-tracker';
import { shouldVirtualizeWebSocket } from '../../../src/network/virtual-websocket';
import { injectBridgeTag, formatPreviewLine } from '../../../src/network/preview-bridge';
import { HttpKernel } from '../../../src/network/http-kernel';
import { previewUrl } from '../../../src/network/preview-url';
import { RequestProxy, type ProxyPort } from '../../../src/network/request-proxy';
import { acceptsAttach, buildMismatch, hostOriginFromHash } from '../../../src/network/relay-core';
import type { KernelToSw } from '../../../src/shared/protocol';

describe('S7.2 relay decisions', () => {
  const allowed = ['https://host.example'];

  it('accepts the host origin from the hash and rejects everyone else', () => {
    expect(hostOriginFromHash('#https://host.example', allowed)).toBe('https://host.example');
    expect(hostOriginFromHash('#https://evil.example', allowed)).toBeNull();
    expect(acceptsAttach('https://evil.example', allowed)).toBe(false);
    expect(acceptsAttach('https://host.example', allowed)).toBe(true);
    expect(buildMismatch('aaa', 'bbb')).toBe(true);
    expect(buildMismatch('aaa', 'aaa')).toBe(false);
  });
});

describe('S7.3 path mode', () => {
  it('parses /__virtual__/{id}/{port}/{path}', () => {
    expect(parseVirtual('/__virtual__/demo/3000/hello')).toEqual({ instanceId: 'demo', port: 3000, path: '/hello' });
    expect(parseVirtual('/__virtual__/demo/3000')).toEqual({ instanceId: 'demo', port: 3000, path: '/' });
    expect(parseVirtual('/src/main.tsx')).toBeNull();
  });

  it('routes a later root-relative fetch by client id, then by a path claim', () => {
    const tracker = new ClientTracker();
    const nav = parseVirtual('/__virtual__/demo/3000/src/main.tsx');
    expect(nav).not.toBeNull();
    tracker.note('client-1', nav!);
    expect(tracker.resolve({ pathname: '/src/app.tsx', clientId: 'client-1' })).toEqual({
      instanceId: 'demo',
      port: 3000,
      path: '/src/app.tsx',
    });
    expect(tracker.resolve({ pathname: '/src/other.tsx' })).toEqual({
      instanceId: 'demo',
      port: 3000,
      path: '/src/other.tsx',
    });
  });

  it('adds COEP and CORP, and COOP on documents', () => {
    const headers = new Headers();
    addIsolationHeaders(headers, true);
    expect(headers.get('cross-origin-embedder-policy')).toBe('credentialless');
    expect(headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(headers.get('cross-origin-opener-policy')).toBe('same-origin');
  });

  it('builds a path-mode preview URL', () => {
    expect(previewUrl({ previewOrigin: 'https://preview.example', instanceId: 'demo' }, 3000, '/')).toBe(
      'https://preview.example/__virtual__/demo/3000/',
    );
    expect(previewUrl({ previewOrigin: 'https://preview.example', instanceId: 'demo', mode: 'subdomain' }, 3000, '/about')).toBe(
      'https://demo-3000.preview.example/about',
    );
  });

  it('routes a reload via preview-session and injects the bridge tag', () => {
    expect(parsePreviewSession('?preview-session=demo:3000')).toEqual({ instanceId: 'demo', port: 3000 });
    const tracker = new ClientTracker();
    expect(tracker.resolve({ pathname: '/about', search: '?preview-session=demo:3000' })).toEqual({
      instanceId: 'demo',
      port: 3000,
      path: '/about',
    });
    expect(injectBridgeTag('<html><head></head><body></body></html>', 'https://host.example')).toContain(
      '/__nn_bridge__.js?host=https%3A%2F%2Fhost.example',
    );
    expect(formatPreviewLine('https://x/', { NO_COLOR: '1' })).toBe('[novanode] ➜  Preview: https://x/\n');
  });

  it('virtualises local WebSocket URLs only', () => {
    expect(shouldVirtualizeWebSocket('ws://preview.example/socket', 'preview.example')).toBe(true);
    expect(shouldVirtualizeWebSocket('ws://127.0.0.1:3000/', 'preview.example')).toBe(true);
    expect(shouldVirtualizeWebSocket('wss://echo.websocket.events/', 'preview.example')).toBe(false);
  });
});

describe('S7.3 RequestProxy', () => {
  function proxyWith(owner?: number) {
    const sent: KernelToSw[] = [];
    const port: ProxyPort = { onmessage: null, postMessage: (msg) => sent.push(msg) };
    const http = new HttpKernel({ post: () => undefined });
    if (owner !== undefined) http.ports.claim(owner, 3000, 'http');
    const proxy = new RequestProxy(http, port, { headTimeoutMs: 30 });
    proxy.start();
    return { sent, port, http, proxy };
  }

  it('answers 502 when nothing is listening', () => {
    const { sent, port } = proxyWith();
    port.onmessage?.({ data: { type: 'proxy-request', reqId: 'r1', port: 3000, method: 'GET', url: '/', headers: [] } });
    expect(sent.map((msg) => msg.type)).toEqual(['proxy-response-head', 'proxy-response-chunk', 'proxy-response-end']);
    expect(sent[0]).toMatchObject({ status: 502 });
    const chunk = sent[1];
    if (chunk?.type === 'proxy-response-chunk') expect(new TextDecoder().decode(chunk.data)).toContain('Nothing is listening on port 3000');
  });

  it('forwards to the owner and maps the response', () => {
    const posted: unknown[] = [];
    const sent: KernelToSw[] = [];
    const port: ProxyPort = { onmessage: null, postMessage: (msg) => sent.push(msg) };
    const http = new HttpKernel({ post: (_pid, msg) => posted.push(msg) });
    http.ports.claim(7, 3000, 'http');
    new RequestProxy(http, port, { headTimeoutMs: 1000 }).start();
    port.onmessage?.({ data: { type: 'proxy-request', reqId: 'r2', port: 3000, method: 'GET', url: '/hi', headers: [] } });
    expect(posted[0]).toMatchObject({ type: 'http-request', reqId: 'r2', url: '/hi' });
    http.handle(7, { type: 'http-response-head', pid: 7, reqId: 'r2', status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']] });
    http.handle(7, { type: 'http-response-chunk', pid: 7, reqId: 'r2', data: new TextEncoder().encode('hello') });
    http.handle(7, { type: 'http-response-end', pid: 7, reqId: 'r2' });
    expect(sent.map((msg) => msg.type)).toEqual(['proxy-response-head', 'proxy-response-chunk', 'proxy-response-end']);
    expect(sent[0]).toMatchObject({ status: 200 });
  });

  it('answers 504 when the worker never sends a head', async () => {
    const { sent, port } = proxyWith(4);
    port.onmessage?.({ data: { type: 'proxy-request', reqId: 'r3', port: 3000, method: 'GET', url: '/', headers: [] } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent[0]).toMatchObject({ type: 'proxy-response-head', status: 504 });
  });
});
