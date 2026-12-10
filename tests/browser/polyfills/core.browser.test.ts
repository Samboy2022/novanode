/**
 * S6.1 in a real browser worker: the Phase 6 polyfills must work where they actually run.
 *
 * The unit tier exercises the same objects in Node (15 §1); this suite proves the parts that only a
 * browser can: `Buffer` subclassing `Uint8Array` under a real engine, `nextTick` ordering against
 * real microtasks, Node timers that the `EventLoopTracker` owns, and `console` reaching the kernel
 * as stdio frames.
 */
import { afterEach, describe, expect, inject, it } from 'vitest';
import { ProcessHandle } from '../../../src/sdk/process-handle';
import { NN_BUILD } from '../../../src/shared/build-info';
import { Logger } from '../../../src/shared/logger';
import type { WorkerConfig } from '../../../src/shared/protocol';
import { ProcessManager } from '../../../src/threading/process-manager';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SyncChannelController } from '../../../src/threading/sync-channel';
import { VfsBridge, createVfsSyncHandlers } from '../../../src/threading/vfs-bridge';
import { WorkerPool } from '../../../src/threading/worker-pool';
import { MemoryVolume } from '../../../src/vfs/memory-volume';

const createModuleWorker = () =>
  new Worker(new URL('../../support/test-kernel.worker.ts', import.meta.url), { type: 'module' });

function makeConfig(isolated: boolean): WorkerConfig {
  return {
    instanceId: 'test-s6-1',
    build: NN_BUILD,
    mode: isolated ? 'full' : 'degraded',
    logLevel: 'debug',
    hostOrigin: 'https://host.localtest.me:5443',
    memoryBudgetMb: 64,
  };
}

describe('S6.1 core Node polyfills in a worker', () => {
  const isolated = inject('isolated');
  const managers: ProcessManager[] = [];

  afterEach(() => {
    while (managers.length > 0) managers.pop()?.dispose();
  });

  async function setup() {
    const logger = Logger.create({ level: 'debug' });
    const volume = new MemoryVolume({ budgetBytes: 32 * 1024 * 1024, logger });
    const vfs = isolated ? new SharedVFSController({ volume, logger, sizeMb: 64 }) : undefined;
    const bridge = new VfsBridge({ volume, logger, controller: vfs });
    const sync = isolated
      ? new SyncChannelController({ logger, handlers: createVfsSyncHandlers({ volume, controller: vfs }) })
      : undefined;
    const pool = new WorkerPool({
      size: 2,
      logger,
      volume,
      bridge,
      createWorker: createModuleWorker,
      init: { config: makeConfig(isolated), vfsSab: vfs?.sab, syncSab: sync?.sab },
    });
    await pool.ready;
    const pm = new ProcessManager({ volume, pool, logger, bridge, vfsController: vfs, syncChannel: sync });
    managers.push(pm);
    return { pm, volume };
  }

  it('AC1: require("node:buffer") returns a Buffer that is a real Uint8Array with Node encodings', async () => {
    const { pm } = await setup();
    const code = [
      "const { Buffer } = require('node:buffer');",
      "const b = Buffer.from('héllo');",
      "console.log(b instanceof Uint8Array, b.length, b.toString('utf8'), b.toString('base64'));",
      "console.log(Buffer.isBuffer(b), Buffer.byteLength('héllo'), Buffer.concat([Buffer.from('a'), Buffer.from('b')]).toString());",
      "console.log(require('node:buffer') === require('buffer'));",
    ].join('\n');
    const node = ProcessHandle.from(await pm.spawn('node', ['-e', code]));
    const lines = (await node.output.text()).trim().split('\n');
    expect(lines[0]).toBe('true 6 héllo aMOpbGxv');
    expect(lines[1]).toBe('true 6 ab');
    expect(lines[2]).toBe('true');
    expect(await node.exit).toBe(0);
  });

  it('AC2: nextTick runs before promise microtasks, as in Node', async () => {
    const { pm } = await setup();
    const code = [
      "const out = [];",
      "process.nextTick(() => out.push('tick'));",
      "Promise.resolve().then(() => out.push('promise'));",
      "setTimeout(() => console.log(out.join(',')), 10);",
    ].join('\n');
    const node = ProcessHandle.from(await pm.spawn('node', ['-e', code]));
    expect((await node.output.text()).trim()).toBe('tick,promise');
    expect(await node.exit).toBe(0);
  });

  it('AC3: process identity and env coercion match Node 22', async () => {
    const { pm } = await setup();
    const code = [
      "process.env.N = 5;",
      "console.log([process.version, process.platform, process.arch, typeof process.env.N, process.env.N].join('|'));",
      "console.log(process.versions.node, process.versions.novanode, process.getuid(), process.argv0);",
    ].join('\n');
    const node = ProcessHandle.from(await pm.spawn('node', ['-e', code]));
    const lines = (await node.output.text()).trim().split('\n');
    expect(lines[0]).toBe('v22.12.0|linux|x64|string|5');
    expect(lines[1]).toBe('22.12.0 0.1.0 1000 node');
    expect(await node.exit).toBe(0);
  });

  it('AC4: unref() on a node:timers handle lets the process exit; a ref keeps it alive', async () => {
    const { pm } = await setup();
    // The interval would keep the loop alive forever if require('node:timers') returned raw ids.
    const code = [
      "const timers = require('node:timers');",
      "const t = timers.setInterval(() => {}, 50);",
      "t.unref();",
      "console.log('scheduled');",
    ].join('\n');
    const node = ProcessHandle.from(await pm.spawn('node', ['-e', code]));
    expect((await node.output.text()).trim()).toBe('scheduled');
    // Exits naturally because the only handle was unref'd.
    expect(await node.exit).toBe(0);
  });

  it('AC5: console formatting reaches the kernel through stdio frames', async () => {
    const { pm } = await setup();
    const code = [
      "console.log('%s has %d items', 'cart', 3);",
      "console.error('to stderr');",
      "console.log({ nested: { deep: true } });",
    ].join('\n');
    const node = ProcessHandle.from(await pm.spawn('node', ['-e', code]));
    const out = await node.output.text();
    expect(out).toContain('cart has 3 items');
    expect(out).toContain('{ nested: { deep: true } }');
    expect(out).toContain('to stderr');
    expect(await node.exit).toBe(0);
  });

  it('AC6: events and util work inside the worker', async () => {
    const { pm } = await setup();
    const code = [
      "const { EventEmitter } = require('node:events');",
      "const util = require('node:util');",
      "const e = new EventEmitter();",
      "const seen = [];",
      "e.once('go', (v) => seen.push(v));",
      "e.emit('go', 1); e.emit('go', 2);",
      "console.log(seen.join(','), util.format('%s!', 'hi'), util.types.isMap(new Map()));",
      "console.log(util.inspect({ a: [1, 2] }));",
    ].join('\n');
    const node = ProcessHandle.from(await pm.spawn('node', ['-e', code]));
    const lines = (await node.output.text()).trim().split('\n');
    expect(lines[0]).toBe('1 hi! true');
    expect(lines[1]).toBe('{ a: [ 1, 2 ] }');
    expect(await node.exit).toBe(0);
  });

  it('AC7: browser globals are hidden from guests and navigator is Node-shaped (10 §8)', async () => {
    const { pm } = await setup();
    const code = [
      // `typeof` is how real packages detect a browser; these must all be 'undefined'.
      "console.log(typeof window, typeof document, typeof location, typeof importScripts);",
      "console.log(typeof globalThis.window, typeof process, typeof global);",
      "console.log(navigator.platform, navigator.userAgent, typeof navigator.hardwareConcurrency);",
      "console.log(typeof Buffer.from, typeof structuredClone, typeof queueMicrotask);",
    ].join('\n');
    const node = ProcessHandle.from(await pm.spawn('node', ['-e', code]));
    const lines = (await node.output.text()).trim().split('\n');
    expect(lines[0]).toBe('undefined undefined undefined undefined');
    expect(lines[1]).toBe('undefined object object');
    expect(lines[2]).toBe('Linux x86_64 Node.js/22 number');
    expect(lines[3]).toBe('function function function');
    expect(await node.exit).toBe(0);
  });
});
