/// <reference lib="webworker" />
import { SharedVFSReader } from '../../../../src/threading/shared-vfs-reader';
import { checkPayload } from '../payload';

declare const self: DedicatedWorkerGlobalScope;

type Cmd =
  | { cmd: 'read-once'; sab: SharedArrayBuffer; path: string }
  | { cmd: 'torture'; sab: SharedArrayBuffer; stop: SharedArrayBuffer; files: number; id: number };

let reader: SharedVFSReader | null = null;
// A `vfs-remap` can arrive before the torture command creates the reader (the worker is spawned and
// compactions start immediately). Dropping it would leave the reader on a retired buffer forever, so
// remember the newest buffer instead and start from it.
let pendingSab: SharedArrayBuffer | null = null;

self.onmessage = async (e: MessageEvent<Cmd | { type: 'vfs-remap'; sab: SharedArrayBuffer; generation: number }>) => {
  const msg = e.data;
  if ('type' in msg) {
    if (msg.type === 'vfs-remap') {
      if (reader) {
        reader.remap(msg.sab);
        self.postMessage({ ack: msg.generation });
      } else {
        pendingSab = msg.sab;
        self.postMessage({ ack: msg.generation });
      }
    }
    return;
  }
  if (msg.cmd === 'read-once') {
    const realPost = self.postMessage.bind(self);
    let posts = 0;
    self.postMessage = ((...args: Parameters<typeof realPost>) => {
      posts++;
      return realPost(...args);
    }) as typeof self.postMessage;
    const r = new SharedVFSReader(msg.sab);
    const data = r.readFile(msg.path);
    const postsDuringRead = posts;
    self.postMessage = realPost;
    realPost({ text: new TextDecoder().decode(data), postsDuringRead });
    return;
  }
  // Torture: read random files until told to stop; yield between batches so vfs-remap arrives.
  reader = new SharedVFSReader(pendingSab ?? msg.sab);
  const stop = new Int32Array(msg.stop);
  let reads = 0;
  let torn = 0;
  let missing = 0;
  let lazy = 0;
  let seed = msg.id * 7919 + 1;
  while (Atomics.load(stop, 0) === 0) {
    for (let i = 0; i < 200; i++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      const path = `/project/t/f${seed % msg.files}`;
      try {
        const b = reader.readFile(path);
        if (!checkPayload(b)) {
          torn++;
          if (torn < 4) {
            const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
            self.postMessage({ dbg: { path, len: b.byteLength, v: b.byteLength >= 8 ? dv.getUint32(0, true) : -1, l: b.byteLength >= 8 ? dv.getUint32(4, true) : -1, gen: reader.generation, retired: reader.retired } });
          }
        }
      } catch (err) {
        if ((err as { code?: string }).code === 'ERR_SYNC_UNAVAILABLE') lazy++;
        else missing++;
        if (missing < 3) self.postMessage({ dbg: { path, code: (err as { code?: string }).code, msg: String(err), gen: reader.generation, retired: reader.retired } });
      }
      reads++;
    }
    await new Promise((r) => setTimeout(r, 0));
  }
  self.postMessage({ reads, torn, missing, lazy, retries: reader.retries, generation: reader.generation });
};
