import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generate } from '../../../scripts/gen-guards';
import {
  isHostToPreview,
  isHostToRelay,
  isKernelToSw,
  isKernelToWorker,
  isPreviewToHost,
  isRelayToHost,
  isRelayToSw,
  isSwToKernel,
  isSwToRelay,
  isWorkerToKernel,
} from '../../../src/shared/protocol.guards';

const bytes = () => new Uint8Array([1, 2, 3]);
const err = { code: 'ENOENT', message: "ENOENT: no such file or directory, open '/x'", syscall: 'open', path: '/x' };
const progress = { jobId: 'j1', status: 'fetching', resolved: 3, total: 10, fetched: 2, fromCache: 1, bytes: 1024, current: 'react' };
const config = { instanceId: 'a1b2', build: 'abc123def456', mode: 'full', logLevel: 'warn', hostOrigin: 'https://app.example.com', memoryBudgetMb: 512 };
const { port1 } = new MessageChannel();
port1.close();

/** One valid sample per message `type` (keys = discriminant values). */
const KERNEL_TO_WORKER: Record<string, unknown> = {
  init: { type: 'init', config, vfsSab: new SharedArrayBuffer(8), syncSab: new SharedArrayBuffer(8) },
  exec: {
    type: 'exec', pid: 100, ppid: 1, pgid: 100, command: { kind: 'node', entry: '/project/a.js' }, args: ['--x'], cwd: '/project',
    env: { HOME: '/home/user', NOVANODE: '1' }, isShell: false, persistent: false, isWorkerThread: false,
    terminal: { cols: 80, rows: 24 }, snapshot: new ArrayBuffer(4), lazyFsPort: port1,
  },
  stdin: { type: 'stdin', data: bytes() },
  signal: { type: 'signal', signal: 'SIGINT' },
  resize: { type: 'resize', cols: 120, rows: 30 },
  'vfs-sync': { type: 'vfs-sync', seq: 7, paths: ['/project/a.js'], files: [{ path: '/project/a.js', data: bytes() }, { path: '/gone', data: null }] },
  'vfs-invalidate': { type: 'vfs-invalidate', prefix: '/project/node_modules' },
  'vfs-remap': { type: 'vfs-remap', sab: new SharedArrayBuffer(16), generation: 2 },
  'fs-events': { type: 'fs-events', watchId: 3, events: [{ type: 'change', path: '/project/a.js' }] },
  'http-request': { type: 'http-request', reqId: 'r1', port: 5173, method: 'GET', url: '/src/main.tsx', headers: [['accept', '*/*']] },
  'http-request-chunk': { type: 'http-request-chunk', reqId: 'r1', data: bytes(), end: true },
  'server-listening': { type: 'server-listening', reqId: 'srv1', port: 5173 },
  'loopback-head': { type: 'loopback-head', reqId: 'r1', status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']] },
  'loopback-chunk': { type: 'loopback-chunk', reqId: 'r1', data: bytes() },
  'loopback-end': { type: 'loopback-end', reqId: 'r1' },
  'ws-open': { type: 'ws-open', connId: 'c1', port: 5173, url: '/', headers: [], protocols: ['vite-hmr'] },
  'ws-message': { type: 'ws-message', connId: 'c1', data: '{"type":"ping"}' },
  'ws-close': { type: 'ws-close', connId: 'c1', code: 1000, reason: '' },
  'child-stdout': { type: 'child-stdout', childPid: 101, data: bytes() },
  'child-stderr': { type: 'child-stderr', childPid: 101, data: bytes() },
  'child-exit': { type: 'child-exit', childPid: 101, code: null, signal: 'SIGTERM' },
  'child-spawned': { type: 'child-spawned', reqId: 's1', error: err },
  'npm-progress': { type: 'npm-progress', jobId: 'j1', progress },
  'npm-done': { type: 'npm-done', jobId: 'j1', result: { added: 3, removed: 0, changed: 0, durationMs: 1200, skippedScripts: ['esbuild'], warnings: [] } },
  'async-result': { type: 'async-result', callId: 9, result: { entries: ['a', 'b'], nested: { ok: true } } },
};

const WORKER_TO_KERNEL: Record<string, unknown> = {
  ready: { type: 'ready', workerId: 'w1', build: 'abc123def456' },
  started: { type: 'started', pid: 100 },
  stdout: { type: 'stdout', pid: 100, data: bytes() },
  stderr: { type: 'stderr', pid: 100, data: bytes() },
  exit: { type: 'exit', pid: 100, code: 130, signal: 'SIGINT' },
  'shell-done': { type: 'shell-done', pid: 100, code: 0 },
  'raw-mode': { type: 'raw-mode', pid: 100, enabled: true },
  'sync-call': { type: 'sync-call', pid: 100, handle: (1 << 16) | 3, call: { kind: 'vfs-op', op: { op: 'write', path: '/a', data: bytes(), flag: 'a' } } },
  'vfs-remap-ack': { type: 'vfs-remap-ack', pid: 100, generation: 2 },
  'async-call': { type: 'async-call', pid: 100, callId: 1, call: { kind: 'egress-fetch', url: 'https://api.example.com/x', method: 'GET', headers: [] } },
  'server-listen': { type: 'server-listen', pid: 100, port: 5173, host: '::', kind: 'http', reqId: 'srv1' },
  'server-close': { type: 'server-close', pid: 100, port: 5173 },
  'loopback-request': { type: 'loopback-request', pid: 100, reqId: 'r1', port: 5173, method: 'GET', url: '/', headers: [['accept', '*/*']] },
  'http-response-head': { type: 'http-response-head', pid: 100, reqId: 'r1', status: 200, statusText: 'OK', headers: [['content-type', 'text/html']] },
  'http-response-chunk': { type: 'http-response-chunk', pid: 100, reqId: 'r1', data: bytes() },
  'http-response-end': { type: 'http-response-end', pid: 100, reqId: 'r1' },
  'ws-accept': { type: 'ws-accept', pid: 100, connId: 'c1', protocol: 'vite-hmr' },
  'ws-send': { type: 'ws-send', pid: 100, connId: 'c1', data: bytes() },
  'ws-close': { type: 'ws-close', pid: 100, connId: 'c1', code: 1001, reason: 'going away' },
  'spawn-child': { type: 'spawn-child', pid: 100, reqId: 's1', command: 'node', args: ['x.js'], opts: { cwd: '/project', env: { A: '1' }, stdio: 'inherit' } },
  'child-stdin': { type: 'child-stdin', pid: 100, childPid: 101, eof: true },
  'child-kill': { type: 'child-kill', pid: 100, childPid: 101, signal: 'SIGTERM' },
  'spawn-thread': { type: 'spawn-thread', pid: 100, reqId: 't1', filename: '/project/w.js', options: { workerData: { n: 1 }, argv: [] } },
  'npm-install': { type: 'npm-install', pid: 100, jobId: 'j1', request: { cwd: '/project', packages: ['react@19'], dev: false, exact: true } },
  log: { type: 'log', pid: 100, level: 'warn', msg: 'slow', data: [1, { a: 'b' }] },
  crash: { type: 'crash', pid: 100, error: err, recentModules: ['/project/a.js'] },
};

/** Extracts the `type` literals of a union from protocol.ts, so new messages can't skip a sample. */
function typesOf(union: string): string[] {
  const src = readFileSync(join(process.cwd(), 'src/shared/protocol.ts'), 'utf8');
  const start = src.indexOf(`export type ${union} =`);
  const end = src.indexOf(';\n\n', start);
  const block = src.slice(start, end);
  const out = new Set<string>();
  // Only union members (`| { type: …`), not nested objects such as fs-events' `{ type: 'change' }`.
  for (const m of block.matchAll(/\|\s*\{\s*type: ((?:'[^']+'(?:\s*\|\s*)?)+)/g)) {
    for (const lit of m[1]!.matchAll(/'([^']+)'/g)) out.add(lit[1]!);
  }
  return [...out].sort();
}

describe('S1.4 protocol guards are generated (AC4)', () => {
  it('protocol.guards.ts is up to date with protocol.ts', () => {
    const committed = readFileSync(join(process.cwd(), 'src/shared/protocol.guards.ts'), 'utf8');
    expect(generate()).toBe(committed);
  });

  it('there is a sample for every message type', () => {
    expect(Object.keys(KERNEL_TO_WORKER).sort()).toEqual(typesOf('KernelToWorker'));
    expect(Object.keys(WORKER_TO_KERNEL).sort()).toEqual(typesOf('WorkerToKernel'));
  });
});

describe('S1.4 protocol guards accept valid messages', () => {
  for (const [type, msg] of Object.entries(KERNEL_TO_WORKER)) {
    it(`KernelToWorker ${type}`, () => {
      expect(isKernelToWorker(msg)).toBe(true);
      // Messages survive postMessage's structured clone (ports/SABs excluded: they need transfer).
      if (!['init', 'exec', 'vfs-remap'].includes(type)) expect(isKernelToWorker(structuredClone(msg))).toBe(true);
    });
  }
  for (const [type, msg] of Object.entries(WORKER_TO_KERNEL)) {
    it(`WorkerToKernel ${type}`, () => expect(isWorkerToKernel(structuredClone(msg))).toBe(true));
  }

  it('SW, relay and preview-bridge messages', () => {
    expect(isSwToKernel({ type: 'proxy-request', reqId: 'r', port: 5173, method: 'POST', url: '/api', headers: [['a', 'b']], body: new ArrayBuffer(2) })).toBe(true);
    expect(isSwToKernel({ type: 'pause', reqId: 'r', paused: true })).toBe(true);
    expect(isKernelToSw({ type: 'proxy-response-head', reqId: 'r', status: 404, statusText: 'Not Found', headers: [] })).toBe(true);
    expect(isKernelToSw({ type: 'proxy-response-chunk', reqId: 'r', data: bytes() })).toBe(true);
    expect(isKernelToSw({ type: 'proxy-response-end', reqId: 'r', error: err })).toBe(true);
    expect(isRelayToHost({ type: 'relay-ready', build: 'abc' })).toBe(true);
    expect(isRelayToHost({ type: 'need-port', instanceId: 'a1b2' })).toBe(true);
    expect(isHostToRelay({ type: 'attach', instanceId: 'a1b2', hostOrigin: 'https://app.example.com', port: port1 })).toBe(true);
    expect(isRelayToSw({ type: 'register-instance', instanceId: 'a1b2', port: port1 })).toBe(true);
    expect(isRelayToSw({ type: 'keepalive' })).toBe(true);
    expect(isSwToRelay({ type: 'registered', instanceId: 'a1b2', build: 'abc' })).toBe(true);
    expect(isSwToRelay({ type: 'need-port', instanceId: 'a1b2' })).toBe(true);
    const source = 'novanode-preview';
    expect(isPreviewToHost({ source, type: 'preview-console', level: 'log', args: ['hi'] })).toBe(true);
    expect(isPreviewToHost({ source, type: 'preview-error', kind: 'error', message: 'x', file: '/src/App.tsx', line: 12, column: 7 })).toBe(true);
    expect(isPreviewToHost({ source, type: 'preview-navigate', url: '/about' })).toBe(true);
    expect(isPreviewToHost({ source, type: 'preview-select', selector: 'div > p', sourceHint: 'src/App.tsx:3' })).toBe(true);
    expect(isPreviewToHost({ source, type: 'pong', nonce: 'n' })).toBe(true);
    expect(isHostToPreview({ type: 'ping', nonce: 'n' })).toBe(true);
  });
});

describe('S1.4 protocol guards reject bad messages (AC4, 16 T5)', () => {
  const ok = { type: 'stdout', pid: 100, data: bytes() };

  it('rejects a __proto__ key at the top level', () => {
    const polluted = JSON.parse('{"type":"started","pid":100,"__proto__":{"isAdmin":true}}');
    expect(Object.keys(polluted)).toContain('__proto__');
    expect(isWorkerToKernel(polluted)).toBe(false);
  });

  it('rejects __proto__ / constructor / prototype nested inside unknown payloads', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const data = JSON.parse(`{"deep":{"list":[{"${key}":{"x":1}}]}}`);
      expect(isWorkerToKernel({ type: 'log', pid: 100, level: 'info', msg: 'm', data }), key).toBe(false);
    }
    const env = JSON.parse('{"A":"1","__proto__":"x"}');
    expect(isWorkerToKernel({ ...WORKER_TO_KERNEL['spawn-child'] as object, opts: { env } })).toBe(false);
  });

  it('rejects unknown keys, unknown types and missing fields', () => {
    expect(isWorkerToKernel(ok)).toBe(true);
    expect(isWorkerToKernel({ ...ok, extra: 1 })).toBe(false);
    expect(isWorkerToKernel({ ...ok, type: 'stdoot' })).toBe(false);
    expect(isWorkerToKernel({ type: 'stdout', data: bytes() })).toBe(false);
    expect(isWorkerToKernel({ type: 'started', pid: '100' })).toBe(false);
    expect(isWorkerToKernel({ type: 'started', pid: Number.NaN })).toBe(false);
    expect(isWorkerToKernel({ ...ok, data: [1, 2, 3] })).toBe(false);
    expect(isKernelToWorker({ type: 'signal', signal: 'SIGKILL' })).toBe(false);
  });

  it('rejects non-plain objects and primitives, and never throws', () => {
    class Msg {
      type = 'started';
      pid = 100;
    }
    expect(isWorkerToKernel(new Msg())).toBe(false);
    expect(isWorkerToKernel(Object.assign(Object.create({ evil: true }), { type: 'started', pid: 100 }))).toBe(false);
    for (const v of [null, undefined, 0, 'started', [], () => 1, Symbol('x')]) expect(isWorkerToKernel(v)).toBe(false);
    const getter = { type: 'started', get pid(): number { throw new Error('boom'); } };
    expect(() => isWorkerToKernel(getter)).not.toThrow();
    expect(isWorkerToKernel(getter)).toBe(false);
    const sym = { type: 'started', pid: 100, [Symbol('s')]: 1 };
    expect(isWorkerToKernel(sym)).toBe(false);
  });

  it('enforces size caps (08 §8.3): url 8 KiB, headers 256 pairs, strings 1 MiB', () => {
    const req = KERNEL_TO_WORKER['http-request'] as Record<string, unknown>;
    expect(isKernelToWorker({ ...req, url: '/' + 'a'.repeat(8 * 1024 - 1) })).toBe(true);
    expect(isKernelToWorker({ ...req, url: '/' + 'a'.repeat(8 * 1024) })).toBe(false);
    const headers = Array.from({ length: 256 }, (_, i) => [`h${i}`, 'v']);
    expect(isKernelToWorker({ ...req, headers })).toBe(true);
    expect(isKernelToWorker({ ...req, headers: [...headers, ['x', 'y']] })).toBe(false);
    expect(isKernelToWorker({ ...req, headers: [['only-one']] })).toBe(false);
    expect(isWorkerToKernel({ type: 'log', pid: 1, level: 'info', msg: 'x'.repeat(1024 * 1024) })).toBe(true);
    expect(isWorkerToKernel({ type: 'log', pid: 1, level: 'info', msg: 'x'.repeat(1024 * 1024 + 1) })).toBe(false);
  });

  it('rejects over-deep unknown payloads', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 40; i++) deep = { n: deep };
    expect(isWorkerToKernel({ type: 'log', pid: 1, level: 'info', msg: 'm', data: deep })).toBe(false);
  });

  it('survives 10,000 random messages without throwing (16 §6 fuzz, smoke)', () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const atoms = [null, undefined, 0, -1, 1e308, 'x', '', true, [], {}, bytes(), '__proto__', 'type', 'pid'];
    const types = [...Object.keys(KERNEL_TO_WORKER), ...Object.keys(WORKER_TO_KERNEL)];
    const value = (depth: number): unknown => {
      const r = rnd();
      if (depth > 3 || r < 0.4) return atoms[Math.floor(rnd() * atoms.length)];
      if (r < 0.6) return Array.from({ length: Math.floor(rnd() * 4) }, () => value(depth + 1));
      const o: Record<string, unknown> = {};
      for (let i = 0; i < Math.floor(rnd() * 5); i++) o[String(atoms[Math.floor(rnd() * atoms.length)])] = value(depth + 1);
      return o;
    };
    for (let i = 0; i < 10_000; i++) {
      const msg = { type: types[Math.floor(rnd() * types.length)], pid: 100, ...(value(0) as object) };
      expect(() => isKernelToWorker(msg) || isWorkerToKernel(msg)).not.toThrow();
    }
    // 10,000 validates is deliberately CPU-heavy; the 5 s default does not fit a loaded machine.
  }, 60_000);
});
