/**
 * `SyncChannelClient` (worker half of SyncChannel, 07 §4.2–§4.3, S3.4): acquires a slot from the
 * lock-free free list, posts `sync-call`, and **blocks this worker** with `Atomics.wait` until the
 * kernel answers. Replies larger than one slot arrive as `CHUNK` frames and are reassembled.
 *
 * Worker only (it blocks); exempt from the kernel lint rule in `eslint.config.js`.
 */
import { SLOT_COUNT, SYNC_ACQUIRE_TIMEOUT_MS, SYNC_VFS_TIMEOUT_MS } from '../shared/constants';
import { utf8Decode } from '../shared/encoding';
import { errorFromJSON, systemError, type NovaErrorJSON } from '../shared/errors';
import type { SyncCall, WorkerToKernel } from '../shared/protocol';
import { FL, FREE_HEAD, GENERATIONS, NEXT, S, W, makeHandle, payloadOffset, slotWord } from './sync-channel';

/** Options for {@link SyncChannelClient}. */
export interface SyncChannelClientOptions {
  pid: number;
  /** Posts a message to the kernel (the worker's `postMessage`). */
  post: (msg: WorkerToKernel) => void;
  /** Pool-exhaustion wait before `EAGAIN` (default 5 s). */
  acquireTimeoutMs?: number;
  /**
   * Polled while waiting on `spawn-sync` / `stdin-read-sync`; returning true abandons the call with
   * `EINTR` (ProcessControl `interruptFlag`, 07 §4.2 step 3). Other calls are never interrupted.
   */
  interrupted?: () => boolean;
}

/** Per-call options. */
export interface SyncCallOptions {
  /** Default 30 s; `spawn-sync` has none. 0 = wait forever. */
  timeoutMs?: number;
}

/** Blocking RPC client (one per worker). */
export class SyncChannelClient {
  private readonly i32: Int32Array;
  private readonly u8: Uint8Array;
  private readonly opts: SyncChannelClientOptions;

  constructor(sab: SharedArrayBuffer, opts: SyncChannelClientOptions) {
    this.i32 = new Int32Array(sab);
    this.u8 = new Uint8Array(sab);
    this.opts = opts;
  }

  /**
   * Makes a blocking call. Returns the decoded JSON reply, or a `Uint8Array` for binary replies.
   * Kernel errors are re-thrown as Node-shaped / `NovaError`s.
   */
  call(call: SyncCall, opts: SyncCallOptions = {}): unknown {
    const timeoutMs = opts.timeoutMs ?? (call.kind === 'spawn-sync' ? 0 : SYNC_VFS_TIMEOUT_MS);
    const handle = this.acquire();
    const slot = handle & 0xffff;
    const statusAt = slotWord(slot, W.STATUS);
    Atomics.store(this.i32, slotWord(slot, W.HANDLE), handle);
    Atomics.store(this.i32, statusAt, S.PENDING);
    try {
      this.opts.post({ type: 'sync-call', pid: this.opts.pid, handle, call });
    } catch (e) {
      this.release(handle);
      throw e;
    }
    // Only calls that can block indefinitely are interruptible (Ctrl-C during execSync or a
    // synchronous stdin read). A plain fs call always completes, as in Node.
    const interrupted = call.kind === 'spawn-sync' || call.kind === 'stdin-read-sync' ? this.opts.interrupted : undefined;
    const parts: Uint8Array[] = [];
    let deadline = timeoutMs > 0 ? performance.now() + timeoutMs : Infinity;
    for (;;) {
      const st = Atomics.load(this.i32, statusAt);
      if (st === S.PENDING || st === S.RESPONDING) {
        const remaining = deadline - performance.now();
        if (remaining <= 0 || (st === S.PENDING && interrupted?.())) {
          // Give the slot back only if the kernel has not started writing (PENDING → IDLE).
          if (Atomics.compareExchange(this.i32, statusAt, S.PENDING, S.IDLE) === S.PENDING) {
            this.release(handle, false);
            throw systemError(remaining <= 0 ? 'ETIMEDOUT' : 'EINTR', call.kind);
          }
          deadline = timeoutMs > 0 ? performance.now() + timeoutMs : Infinity; // kernel is mid-reply: let it finish
          continue;
        }
        Atomics.wait(this.i32, statusAt, st, Math.min(remaining, interrupted ? 50 : remaining));
        continue;
      }
      const len = this.i32[slotWord(slot, W.LENGTH)]!;
      const at = payloadOffset(slot);
      parts.push(this.u8.slice(at, at + len));
      if (st === S.CHUNK) {
        Atomics.store(this.i32, statusAt, S.PENDING);
        Atomics.notify(this.i32, statusAt);
        if (timeoutMs > 0) deadline = performance.now() + timeoutMs;
        continue;
      }
      const flags = this.i32[slotWord(slot, W.FLAGS)]!;
      this.release(handle);
      const bytes = parts.length === 1 ? parts[0]! : concat(parts);
      if (st === S.ERROR) throw errorFromJSON(JSON.parse(utf8Decode(bytes)) as NovaErrorJSON);
      return flags & FL.BINARY ? bytes : JSON.parse(utf8Decode(bytes));
    }
  }

  /**
   * Pops a free slot (CAS on the tagged head, 07 §4.2 step 1). Waits up to `acquireTimeoutMs`
   * (5 s) for one to be released, then throws `EAGAIN`. Returns the handle.
   */
  acquire(timeoutMs = this.opts.acquireTimeoutMs ?? SYNC_ACQUIRE_TIMEOUT_MS): number {
    const i32 = this.i32;
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const head = Atomics.load(i32, FREE_HEAD);
      if (head === -1) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw systemError('EAGAIN', 'sync-call');
        Atomics.wait(i32, FREE_HEAD, -1, Math.min(50, remaining));
        continue;
      }
      const slot = head & 0xffff;
      if (slot >= SLOT_COUNT) continue; // torn read; retry
      const next = Atomics.load(i32, NEXT + slot);
      const newHead = next === -1 ? -1 : makeHandle(Atomics.load(i32, GENERATIONS + next), next);
      if (Atomics.compareExchange(i32, FREE_HEAD, head, newHead) === head) {
        return makeHandle(Atomics.load(i32, GENERATIONS + slot), slot);
      }
    }
  }

  /** Bumps the slot generation (stale replies are now ignored), marks it IDLE and pushes it back. */
  release(handle: number, setIdle = true): void {
    const i32 = this.i32;
    const slot = handle & 0xffff;
    const gen = Atomics.add(i32, GENERATIONS + slot, 1) + 1;
    if (setIdle) Atomics.store(i32, slotWord(slot, W.STATUS), S.IDLE);
    const tagged = makeHandle(gen, slot);
    for (;;) {
      const head = Atomics.load(i32, FREE_HEAD);
      Atomics.store(i32, NEXT + slot, head === -1 ? -1 : head & 0xffff);
      if (Atomics.compareExchange(i32, FREE_HEAD, head, tagged) === head) break;
    }
    Atomics.notify(i32, FREE_HEAD);
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}
