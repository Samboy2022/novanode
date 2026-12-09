/// <reference lib="webworker" />
import { SyncChannelClient } from '../../../../src/threading/sync-channel-client';

declare const self: DedicatedWorkerGlobalScope;

type Cmd =
  | { cmd: 'writes'; sab: SharedArrayBuffer; pid: number; count: number }
  | { cmd: 'big'; sab: SharedArrayBuffer; pid: number; path: string }
  | { cmd: 'exhaust'; sab: SharedArrayBuffer; pid: number }
  | { cmd: 'timeout'; sab: SharedArrayBuffer; pid: number; timeoutMs: number };

const post = (m: unknown) => self.postMessage(m);

self.onmessage = (e: MessageEvent<Cmd>) => {
  const msg = e.data;
  const client = new SyncChannelClient(msg.sab, { pid: msg.pid, post: (m) => post({ kernel: m }) });
  try {
    if (msg.cmd === 'writes') {
      const seqs: number[] = [];
      for (let i = 0; i < msg.count; i++) {
        const data = new TextEncoder().encode(`pid ${msg.pid} #${i}`);
        const r = client.call({ kind: 'vfs-write', path: `/project/p${msg.pid}-${i}.txt`, data }) as { seq: number };
        seqs.push(r.seq);
      }
      post({ done: { seqs } });
    } else if (msg.cmd === 'big') {
      const bytes = client.call({ kind: 'resolve-lazy-sync', path: msg.path }) as Uint8Array;
      let sum = 0;
      for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i]! * (i % 251)) % 1_000_000_007;
      post({ done: { length: bytes.length, sum } });
    } else if (msg.cmd === 'exhaust') {
      for (let i = 0; i < 64; i++) client.acquire();
      const t0 = performance.now();
      try {
        client.call({ kind: 'vfs-op', op: { op: 'mkdir', path: '/project/x', recursive: true } });
        post({ done: { error: null } });
      } catch (err) {
        post({ done: { error: (err as { code?: string }).code, waitedMs: performance.now() - t0 } });
      }
    } else {
      try {
        client.call({ kind: 'vfs-op', op: { op: 'mkdir', path: '/project/slow', recursive: true } }, { timeoutMs: msg.timeoutMs });
        post({ done: { error: null } });
      } catch (err) {
        post({ done: { error: (err as { code?: string }).code } });
      }
    }
  } catch (err) {
    post({ done: { error: String(err) } });
  }
};
