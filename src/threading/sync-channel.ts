/**
 * SyncChannel — blocking RPC from workers to the kernel (07 §4, S3.4, FR-3.4/3.5).
 *
 * This file holds the shared layout and the **kernel** half (`SyncChannelController`), which only
 * stores and `Atomics.notify`s (golden rule 2). The worker half (`SyncChannelClient`, which blocks
 * with `Atomics.wait`) lives in `sync-channel-client.ts`.
 *
 * ```text
 * SLOTS  64 × 16,384 B (4,096 Int32 each)
 *   [0] STATUS  0 IDLE · 1 PENDING · 2 COMPLETE · 3 ERROR · 4 CHUNK · 5 RESPONDING
 *   [1] CODE    errno (ERROR) / chunk index
 *   [2] LENGTH  payload bytes in this frame
 *   [3] FLAGS   bit0 JSON · bit1 binary · bit2 last chunk
 *   [4] HANDLE  (generation << 16) | slot
 *   [8..]       payload (16,352 B)
 * TAIL   FREE_HEAD ((tag << 16) | slot, -1 empty) · NEXT[64] · GENERATIONS[64]
 * ```
 * `RESPONDING` (5) is set by the kernel with a compare-and-swap from `PENDING` before it writes a
 * frame, so a worker that times out (`PENDING → IDLE`) and the kernel can never both own a slot.
 */
import { SLOT_BYTES, SLOT_COUNT, SLOT_HEADER_INTS, SLOT_PAYLOAD_BYTES, SYNC_VFS_TIMEOUT_MS } from '../shared/constants';
import { utf8Encode } from '../shared/encoding';
import { errorToJSON, novaError, type NovaError, type NovaErrorJSON } from '../shared/errors';
import type { Logger } from '../shared/logger';
import type { SyncCall } from '../shared/protocol';

/** Slot status values. */
export const S = { IDLE: 0, PENDING: 1, COMPLETE: 2, ERROR: 3, CHUNK: 4, RESPONDING: 5 } as const;
/** Slot header word offsets (Int32, relative to the slot). */
export const W = { STATUS: 0, CODE: 1, LENGTH: 2, FLAGS: 3, HANDLE: 4 } as const;
/** Frame flags. */
export const FL = { JSON: 1, BINARY: 2, LAST: 4 } as const;

export const SLOT_INTS = SLOT_BYTES / 4;
/** Int32 index of `FREE_HEAD`. */
export const FREE_HEAD = SLOT_COUNT * SLOT_INTS;
/** Int32 index of `NEXT[0]`. */
export const NEXT = FREE_HEAD + 1;
/** Int32 index of `GENERATIONS[0]`. */
export const GENERATIONS = NEXT + SLOT_COUNT;
/** Total buffer size (8-byte aligned). */
export const SYNC_CHANNEL_BYTES = (((GENERATIONS + SLOT_COUNT) * 4 + 7) >> 3) << 3;
/** Byte offset of a slot's payload. */
export const payloadOffset = (slot: number) => slot * SLOT_BYTES + SLOT_HEADER_INTS * 4;
/** Int32 index of a slot's header word. */
export const slotWord = (slot: number, word: number) => slot * SLOT_INTS + word;
/** Packs a handle. Generations use 15 bits so handles stay positive. */
export const makeHandle = (generation: number, slot: number) => ((generation & 0x7fff) << 16) | slot;

/** Creates an initialised SyncChannel buffer: every slot IDLE and on the free list. */
export function createSyncChannelBuffer(): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(SYNC_CHANNEL_BYTES);
  const i32 = new Int32Array(sab);
  for (let s = 0; s < SLOT_COUNT; s++) i32[NEXT + s] = s + 1 < SLOT_COUNT ? s + 1 : -1;
  Atomics.store(i32, FREE_HEAD, makeHandle(0, 0));
  return sab;
}

/** What a handler may return: JSON-serialisable data or raw bytes (sent as a binary payload). */
export type SyncReply = unknown;

/** Handler context. */
export interface SyncCallContext {
  pid: number;
}

/** Handlers per call kind. Missing kinds answer `ERR_NOT_SUPPORTED`. */
export type SyncHandlers = {
  [K in SyncCall['kind']]?: (call: Extract<SyncCall, { kind: K }>, ctx: SyncCallContext) => SyncReply | Promise<SyncReply>;
};

/** A `sync-call` message as received from a worker (already guard-validated). */
export interface SyncCallMessage {
  pid: number;
  handle: number;
  call: SyncCall;
}

/** Options for {@link SyncChannelController}. */
export interface SyncChannelControllerOptions {
  logger: Logger;
  handlers: SyncHandlers;
  sab?: SharedArrayBuffer;
  /** Max wait for a worker to consume a chunk (default 30 s). */
  chunkTimeoutMs?: number;
}

type WaitAsync = (ta: Int32Array, index: number, value: number, timeout?: number) => { async: boolean; value: Promise<string> | string };

/** Kernel half: answers `sync-call`s by writing slots and notifying (never waits). */
export class SyncChannelController {
  readonly sab: SharedArrayBuffer;
  private readonly i32: Int32Array;
  private readonly u8: Uint8Array;
  private readonly log: Logger;
  private handlers: SyncHandlers;
  private readonly chunkTimeoutMs: number;
  /** Calls dropped because their handle was stale (tests, diagnostics). */
  staleDropped = 0;

  constructor(opts: SyncChannelControllerOptions) {
    this.sab = opts.sab ?? createSyncChannelBuffer();
    this.i32 = new Int32Array(this.sab);
    this.u8 = new Uint8Array(this.sab);
    this.log = opts.logger.child('sync-channel');
    this.handlers = opts.handlers;
    this.chunkTimeoutMs = opts.chunkTimeoutMs ?? SYNC_VFS_TIMEOUT_MS;
  }

  /**
   * Adds handlers after construction.
   *
   * Needed because the handler set is owned by more than one subsystem and their lifetimes differ: the
   * VFS handlers exist as soon as the volume does, while the `fd-*` and child handlers live on the
   * `ProcessManager`, which is created later (and, in tests, after the channel). Merging keeps the
   * single `SyncChannelController` the workers see while letting each owner register its own calls.
   */
  mergeHandlers(extra: SyncHandlers): void {
    this.handlers = { ...this.handlers, ...extra };
  }

  /** True if `handle` still names a pending request (generation matches, 07 §4.2 step 4). */
  isCurrent(handle: number): boolean {
    const slot = handle & 0xffff;
    if (!Number.isInteger(handle) || handle < 0 || slot >= SLOT_COUNT) return false;
    const gen = Atomics.load(this.i32, GENERATIONS + slot) & 0x7fff;
    return gen === handle >>> 16 && Atomics.load(this.i32, slotWord(slot, W.HANDLE)) === handle;
  }

  /**
   * Notifies all currently `PENDING` slots so workers whose `ProcessControl.interruptFlag` was
   * just raised wake immediately from `Atomics.wait` and observe `EINTR` (S4.3 AC4).
   */
  wakePendingSlots(): void {
    for (let s = 0; s < SLOT_COUNT; s++) {
      const at = slotWord(s, W.STATUS);
      if (Atomics.load(this.i32, at) === S.PENDING) Atomics.notify(this.i32, at);
    }
  }

  /** Handles one `sync-call`. Never throws; stale handles are dropped and logged. */
  async handle(msg: SyncCallMessage): Promise<void> {
    if (!this.isCurrent(msg.handle) || Atomics.load(this.i32, slotWord(msg.handle & 0xffff, W.STATUS)) !== S.PENDING) {
      this.drop(msg, 'before handling');
      return;
    }
    let status: number = S.COMPLETE;
    let flags: number = FL.JSON;
    let code = 0;
    let bytes: Uint8Array;
    try {
      const handler = this.handlers[msg.call.kind] as ((c: SyncCall, ctx: SyncCallContext) => unknown) | undefined;
      if (!handler) throw notImplemented(msg.call.kind);
      const reply = await handler(msg.call, { pid: msg.pid });
      if (reply instanceof Uint8Array) {
        flags = FL.BINARY;
        bytes = reply;
      } else {
        bytes = utf8Encode(JSON.stringify(reply ?? null));
      }
    } catch (e) {
      status = S.ERROR;
      const json = errorToJSON(e);
      code = typeof (e as { errno?: unknown }).errno === 'number' ? (e as { errno: number }).errno : -1;
      bytes = utf8Encode(JSON.stringify(json));
    }
    await this.deliver(msg, status, flags, code, bytes);
  }

  private drop(msg: SyncCallMessage, when: string): void {
    this.staleDropped++;
    this.log.debug('stale sync handle dropped', { pid: msg.pid, handle: msg.handle, kind: msg.call.kind, when }, msg.pid);
  }

  /** Writes the reply in frames of ≤ 16,352 bytes (07 §4.2 step 4). */
  private async deliver(msg: SyncCallMessage, status: number, flags: number, code: number, bytes: Uint8Array): Promise<void> {
    const slot = msg.handle & 0xffff;
    const statusAt = slotWord(slot, W.STATUS);
    let offset = 0;
    let chunk = 0;
    for (;;) {
      // Claim the slot; fails if the worker timed out and released it, or the handle is stale.
      if (!this.isCurrent(msg.handle) || Atomics.compareExchange(this.i32, statusAt, S.PENDING, S.RESPONDING) !== S.PENDING) {
        this.drop(msg, `chunk ${chunk}`);
        return;
      }
      const n = Math.min(SLOT_PAYLOAD_BYTES, bytes.byteLength - offset);
      this.u8.set(bytes.subarray(offset, offset + n), payloadOffset(slot));
      offset += n;
      const last = offset >= bytes.byteLength;
      this.i32[slotWord(slot, W.LENGTH)] = n;
      this.i32[slotWord(slot, W.FLAGS)] = flags | (last ? FL.LAST : 0);
      this.i32[slotWord(slot, W.CODE)] = last && status === S.ERROR ? code : chunk;
      Atomics.store(this.i32, statusAt, last ? status : S.CHUNK);
      Atomics.notify(this.i32, statusAt);
      if (last) return;
      chunk++;
      if (!(await this.waitWhileChunk(statusAt))) {
        this.log.warn('worker did not consume a sync chunk in time', { pid: msg.pid, chunk }, msg.pid);
        return;
      }
    }
  }

  /** Waits (asynchronously) until the worker re-armed the slot after reading a chunk. */
  private async waitWhileChunk(statusAt: number): Promise<boolean> {
    const deadline = performance.now() + this.chunkTimeoutMs;
    const waitAsync = (Atomics as unknown as { waitAsync?: WaitAsync }).waitAsync;
    while (Atomics.load(this.i32, statusAt) === S.CHUNK) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      if (waitAsync) {
        const r = waitAsync(this.i32, statusAt, S.CHUNK, remaining);
        if (r.async) await r.value;
      } else {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    return true;
  }
}

/** Loud, catalogued answer for a call whose handler arrives in a later phase (BUILD-PLAN P3.T4.5). */
function notImplemented(kind: string): NovaError {
  return novaError('ERR_NOT_SUPPORTED', { api: `Synchronous '${kind}'` });
}

/** Re-exported for the client and tests. */
export type { NovaErrorJSON };
