/// <reference lib="webworker" />
import type { KernelToWorker } from '../../../../src/shared/protocol';
import { LazyFsClient } from '../../../../src/threading/lazy-fs';
import { SnapshotView } from '../../../../src/threading/snapshot-view';
import { WorkerVFS } from '../../../../src/threading/worker-vfs';

declare const self: DedicatedWorkerGlobalScope;

type Cmd =
  | { cmd: 'init'; snapshot: ArrayBuffer; lazyFsPort: MessagePort }
  | { cmd: 'readSync'; path: string }
  | { cmd: 'readAsync'; path: string }
  | { cmd: 'readdirAsync'; path: string }
  | { cmd: 'stats' };

let vfs: WorkerVFS | null = null;
let lazy: LazyFsClient | null = null;

const result = (fn: () => unknown) => {
  try {
    const v = fn();
    return { ok: v instanceof Uint8Array ? new TextDecoder().decode(v) : v };
  } catch (e) {
    const err = e as { code?: string; message?: string; path?: string };
    return { error: { code: err.code, message: err.message, path: err.path } };
  }
};

self.onmessage = async (e: MessageEvent<Cmd | KernelToWorker>) => {
  const msg = e.data;
  if ('type' in msg) {
    vfs?.onKernelMessage(msg);
    self.postMessage({ synced: msg.type });
    return;
  }
  switch (msg.cmd) {
    case 'init':
      lazy = new LazyFsClient(msg.lazyFsPort);
      vfs = new WorkerVFS({ snapshot: new SnapshotView(msg.snapshot), lazy });
      self.postMessage({ ready: true, detached: msg.snapshot.byteLength === 0 });
      return;
    case 'readSync':
      self.postMessage(result(() => vfs!.readFile(msg.path)));
      return;
    case 'readAsync':
      try {
        self.postMessage({ ok: new TextDecoder().decode(await vfs!.readFileAsync(msg.path)) });
      } catch (err) {
        self.postMessage({ error: { code: (err as { code?: string }).code } });
      }
      return;
    case 'readdirAsync':
      self.postMessage({ ok: (await vfs!.readdirAsync(msg.path)).map((d) => d.name) });
      return;
    case 'stats':
      self.postMessage({ ok: { requests: lazy!.requests } });
  }
};
