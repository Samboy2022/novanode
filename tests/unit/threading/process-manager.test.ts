import { TEST_TARGET_NAMES } from '../../support/test-targets';
import { describe, expect, it } from 'vitest';
import { ProcessHandle } from '../../../src/sdk/process-handle';
import { NN_BUILD } from '../../../src/shared/build-info';
import { Logger } from '../../../src/shared/logger';
import type { WorkerConfig } from '../../../src/shared/protocol';
import { DEFAULT_PROCESS_ENV, resolveCommand } from '../../../src/threading/command-resolver';
import { KernelPipe } from '../../../src/threading/kernel-pipe';
import { ProcessManager } from '../../../src/threading/process-manager';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SyncChannelController } from '../../../src/threading/sync-channel';
import { VfsBridge, createVfsSyncHandlers } from '../../../src/threading/vfs-bridge';
import { WorkerPool } from '../../../src/threading/worker-pool';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import { createInProcessWorker } from './worker-pool.test';

const enc = (s: string) => new TextEncoder().encode(s);

function makeConfig(): WorkerConfig {
  return {
    instanceId: 'unit-s4-2',
    build: NN_BUILD,
    mode: 'full',
    logLevel: 'debug',
    hostOrigin: 'https://host.localtest.me:5443',
    memoryBudgetMb: 64,
  };
}

async function makeProcessManager(maxProcesses = 32) {
  const logger = Logger.create({ level: 'debug' });
  const volume = new MemoryVolume({ budgetBytes: 16 * 1024 * 1024, logger });
  const vfs = new SharedVFSController({ volume, logger, sizeMb: 64 });
  const bridge = new VfsBridge({ volume, logger, controller: vfs });
  const sync = new SyncChannelController({ logger, handlers: createVfsSyncHandlers({ volume, controller: vfs }) });
  const pool = new WorkerPool({
    size: 2,
    logger,
    bridge,
    init: { config: makeConfig(), vfsSab: vfs.sab, syncSab: sync.sab },
    createWorker: () => createInProcessWorker().worker,
  });
  await pool.ready;
  const releasedPorts: number[] = [];
  const pm = new ProcessManager({
    builtinCommands: TEST_TARGET_NAMES,
    volume,
    pool,
    logger,
    bridge,
    vfsController: vfs,
    syncChannel: sync,
    maxProcesses,
    onReleasePorts: (pid) => releasedPorts.push(pid),
  });
  return { logger, volume, pool, pm, releasedPorts };
}

describe('S4.2 resolveCommand, ProcessManager, KernelPipe and cleanup (unit, Node)', () => {
  it('resolveCommand follows 08 §3 order: builtins (shell only) → path+shebang → node/npm/npx/sh/bash → PATH .bin → null', () => {
    const logger = Logger.create({ level: 'error' });
    const volume = new MemoryVolume({ budgetBytes: 8 * 1024 * 1024, logger });

    // 1. Shell builtins only when isShellCaller is true
    expect(resolveCommand(volume, 'cd', { cwd: '/project', env: DEFAULT_PROCESS_ENV, isShellCaller: true })).toEqual({
      kind: 'builtin',
      entry: 'cd',
    });
    expect(resolveCommand(volume, 'cd', { cwd: '/project', env: DEFAULT_PROCESS_ENV, isShellCaller: false })).toBeNull();

    // 2. Path with shebang (including symlink)
    volume.apply({ op: 'write', path: '/project/cli.js', data: enc('#!/usr/bin/env node\nconsole.log(1);\n'), mode: 0o755 });
    volume.apply({ op: 'write', path: '/project/run.sh', data: enc('#!/bin/sh\necho hi\n'), mode: 0o755 });
    expect(resolveCommand(volume, './cli.js', { cwd: '/project', env: DEFAULT_PROCESS_ENV })).toEqual({
      kind: 'node',
      entry: '/project/cli.js',
    });
    expect(resolveCommand(volume, './run.sh', { cwd: '/project', env: DEFAULT_PROCESS_ENV })).toEqual({
      kind: 'shell',
      entry: '/project/run.sh',
    });

    // 3. Built-in tools node / npm / npx / sh / bash
    expect(resolveCommand(volume, 'node', { cwd: '/project', env: DEFAULT_PROCESS_ENV })).toEqual({ kind: 'node', entry: 'node' });
    expect(resolveCommand(volume, 'npm', { cwd: '/project', env: DEFAULT_PROCESS_ENV })).toEqual({ kind: 'bin', entry: 'npm' });
    expect(resolveCommand(volume, 'npx', { cwd: '/project', env: DEFAULT_PROCESS_ENV })).toEqual({ kind: 'bin', entry: 'npx' });
    expect(resolveCommand(volume, 'sh', { cwd: '/project', env: DEFAULT_PROCESS_ENV })).toEqual({ kind: 'shell', entry: 'sh' });
    expect(resolveCommand(volume, 'bash', { cwd: '/project', env: DEFAULT_PROCESS_ENV })).toEqual({ kind: 'shell', entry: 'bash' });

    // 4. PATH search for .bin shims (symlinks to real files)
    volume.apply({ op: 'mkdir', path: '/project/node_modules/vite/bin', recursive: true });
    volume.apply({ op: 'mkdir', path: '/project/node_modules/.bin', recursive: true });
    volume.apply({
      op: 'write',
      path: '/project/node_modules/vite/bin/vite.js',
      data: enc('#!/usr/bin/env node\n'),
      mode: 0o755,
    });
    volume.apply({ op: 'symlink', target: '../vite/bin/vite.js', path: '/project/node_modules/.bin/vite' });
    expect(resolveCommand(volume, 'vite', { cwd: '/project', env: DEFAULT_PROCESS_ENV })).toEqual({
      kind: 'bin',
      entry: '/project/node_modules/vite/bin/vite.js',
    });

    // 5. Unknown → null (caller turns into exit 127)
    expect(resolveCommand(volume, 'nonexistent-cmd', { cwd: '/project', env: DEFAULT_PROCESS_ENV })).toBeNull();
  });

  it('rejects missing cwd with ENOENT, inherits env from parent then overrides, and cleans up children/ports/fds on exit', async () => {
    const { pm, volume, releasedPorts } = await makeProcessManager();

    await expect(pm.spawn('__test-echo', ['x'], { cwd: '/no-such-dir' })).rejects.toMatchObject({
      code: 'ENOENT',
      path: '/no-such-dir',
    });
    volume.apply({ op: 'write', path: '/project/file.txt', data: enc('hello') });
    await expect(pm.spawn('__test-echo', ['x'], { cwd: '/project/file.txt' })).rejects.toMatchObject({
      code: 'ENOTDIR',
    });

    // Parent process with custom env + open fd + one non-detached child and one detached child.
    const parent = ProcessHandle.from(
      await pm.spawn('__test-sleep', ['10000'], { env: { PARENT_VAR: 'from-parent', OVERRIDE_ME: 'parent' } }),
    );
    const fd = pm.fdTable(parent.pid)!.open('/project/file.txt', 'r');
    expect(fd).toBe(3);

    const attachedChild = await pm.spawn('__test-sleep', ['10000'], {
      ppid: parent.pid,
      env: { OVERRIDE_ME: 'child' },
    });
    const detachedChild = await pm.spawn('__test-sleep', ['10000'], {
      ppid: parent.pid,
      detached: true,
    });

    expect(pm.get(attachedChild.pid)?.env).toMatchObject({
      PARENT_VAR: 'from-parent',
      OVERRIDE_ME: 'child',
      NOVANODE: '1',
    });

    // Killing parent kills non-detached child, keeps detached child alive, releases ports & closes fds.
    parent.kill('SIGKILL');
    expect(await parent.exit).toBe(137);
    expect(await attachedChild.exit).toBe(137);
    expect(pm.get(detachedChild.pid)?.status).toBe('running');
    expect(releasedPorts).toContain(parent.pid);
    expect(pm.fdTable(parent.pid)).toBeUndefined();

    detachedChild.kill('SIGKILL');
    expect(await detachedChild.exit).toBe(137);
    pm.dispose();
  });

  it('KernelPipe enforces 64 KiB high-water backpressure until consumer reads', async () => {
    const pipe = new KernelPipe(1024); // 1 KiB high-water mark for fast test
    const writer = pipe.writable.getWriter();
    const reader = pipe.readable.getReader();

    await writer.write(new Uint8Array(600));
    expect(pipe.paused).toBe(false);

    // Second 600-byte write crosses 1,024 B → writer blocks until reader drains below high-water.
    let secondSettled = false;
    const secondWrite = writer.write(new Uint8Array(600)).then(() => {
      secondSettled = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(pipe.paused).toBe(true);
    expect(secondSettled).toBe(false);

    const firstRead = await reader.read();
    expect(firstRead.value?.byteLength).toBe(600);
    await secondWrite;
    expect(secondSettled).toBe(true);
    expect(pipe.paused).toBe(false);

    await writer.close();
    const secondRead = await reader.read();
    expect(secondRead.value?.byteLength).toBe(600);
    const eof = await reader.read();
    expect(eof.done).toBe(true);
  });
});
