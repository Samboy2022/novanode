# 07 — VFS, Shared Memory & Synchronous Calls (Technical Spec)

Covers: `MemoryVolume`, `WatchRegistry`, `FdTable`, `SharedVFSController` / `SharedVFSReader`, `SyncChannelController` /
`SyncChannelClient`, `LazyFsServer` / `LazyFsClient`, binary snapshots and OPFS persistence.
Files: `src/vfs/*`, `src/threading/shared-vfs*.ts` (controller, image, layout, reader), `src/threading/path-resolve.ts`, `src/threading/worker-vfs.ts`, `src/threading/snapshot-view.ts`, `src/threading/sync-channel.ts` (kernel) + `sync-channel-client.ts` (worker), `src/threading/lazy-fs.ts`, `src/threading/vfs-bridge.ts`, `src/threading/process-control.ts`, `src/persistence/snapshot-store.ts`.

---

## 1. Design summary

```
          writes (VfsOp)                         sync reads (no messages)
Worker ───────────────▶ Kernel: MemoryVolume ──mirror──▶ SharedVFS (SAB) ◀──── Worker SharedVFSReader
   ▲   SyncChannel ack        │                                                     │
   └──────────────────────────┘ vfs-sync {paths, seq} broadcast ──────────────▶ caches invalidated
```

- MemoryVolume is the **truth**. SharedVFS is a **cache** that may lag by at most one kernel tick, and never shows torn data.
- A worker that wrote a file must see its own write immediately → the worker keeps a **local overlay** of its own writes until the kernel's `seq` passes the write's `seq`.

## 2. MemoryVolume

### 2.1 Class surface (kernel only)

```ts
class MemoryVolume {
  constructor(opts: { budgetBytes: number; clock?: () => number; logger: Logger });
  readonly seq: number;                     // increments on every successful op
  apply(op: VfsOp, ctx: OpContext): OpResult;  // the ONLY mutation entry point
  applyBatch(ops: VfsOp[], ctx: OpContext): OpResult[]; // atomic: all or nothing
  stat(path: string, opts?: { follow?: boolean }): StatResult;   // throws ENOENT…
  readFile(path: string): Uint8Array;        // returns a view; callers must not mutate
  readdir(path: string, withTypes?: boolean): string[] | Dirent[];
  readlink(path: string): string;
  realpath(path: string): string;
  exists(path: string): boolean;
  usage(): { bytes: number; files: number; dirs: number; symlinks: number };
  on(event: 'op', fn: (op: VfsOp, result: OpResult, seq: number) => void): Unsubscribe;
  toSnapshot(filter?: (path: string) => boolean): VFSBinarySnapshot;
  static fromSnapshot(s: VFSBinarySnapshot, opts): MemoryVolume;
}
interface OpContext { pid: number; uid: number; umask: number; } // pid 1 = kernel/SDK
```

### 2.2 Path rules
1. Input may be relative; resolve against `ctx.cwd` (SDK default `/project`) using `posix.resolve`.
2. Reject NUL bytes → `ERR_INVALID_ARG_VALUE`. Max length 4,096 bytes → `ENAMETOOLONG`; segment > 255 bytes → `ENAMETOOLONG`.
3. Lookup walks segments from root. For each intermediate segment: must be a dir (`ENOTDIR`) or a symlink (follow, counting hops; > 40 → `ELOOP`).
4. Final segment follows symlinks unless `follow: false` (`lstat`, `readlink`, `unlink`, `rename` source).
5. `..` is resolved **after** symlink expansion for correctness (`/a/link/..` where `link → /x/y` resolves to `/x`).

### 2.3 Initial tree
```
/            dir 0755
/project     dir 0755   (default cwd; host files mount here)
/tmp         dir 1777
/home/user   dir 0755   (HOME)
/usr/local/bin  dir 0755  (shims: node, npm, npx, sh → resolved by shell)
/dev/null, /dev/stdin, /dev/stdout, /dev/stderr, /dev/urandom   (special nodes handled by fs polyfill)
/proc/self/…  (virtual, generated on read: cwd, environ, status)
```

### 2.4 Operation semantics (must match Node/Linux)

| Op | Key behaviour | Errors |
|---|---|---|
| `write` flag `w` | create or truncate; parent must exist | `ENOENT` parent, `EISDIR` target dir |
| `write` flag `wx` | fail if exists | `EEXIST` |
| `write` flag `a` | append | — |
| `mkdir` | `recursive` creates parents, returns first created path | `EEXIST` (non-recursive), `ENOTDIR` |
| `rm` | `recursive` deletes tree; `force` ignores `ENOENT` | `EISDIR` (dir without recursive) |
| `rmdir` | dir must be empty | `ENOTEMPTY`, `ENOTDIR` |
| `rename` | atomic; replaces file; replaces empty dir; dir into own subtree forbidden | `EINVAL`, `ENOTEMPTY`, `EISDIR`, `ENOTDIR` |
| `symlink` | target stored as given (may be relative/dangling) | `EEXIST` |
| `link` | hard link to files only; `nlink++` | `EPERM` for dirs |
| `chmod` | sets permission bits (no enforcement except `x` for shell exec) | — |
| `utimes` | sets atime/mtime; ctime = now | — |

Timestamps: every content change sets `mtimeMs = ctimeMs = clock()`; the clock is **monotonic per volume**
(`max(Date.now(), last + 1)`) so two writes in the same millisecond still produce different mtimes (needed by Vite/Tailwind change detection).

### 2.5 Budget accounting
`bytesUsed` = Σ file content lengths + 64 bytes per node. Before applying, compute delta; if `bytesUsed + delta > budget` → throw `ENOSPC` (`hint` from `ERR_MEMORY_BUDGET`). At ≥ 80 % emit `memory-pressure` once per crossing.

### 2.6 WatchRegistry
```ts
watch(path, { recursive, persistent }, listener: (e: { type: 'change' | 'rename'; path: string; seq: number }) => void): WatchHandle
```
- Index watchers in a `Map<dirPath, Set<Watcher>>`; on each op, walk the op's path ancestors (O(depth)) to find recursive watchers.
- Event mapping: content write → `change`; create/delete/rename → `rename` on both old and new paths (Node semantics).
- Delivery: synchronous inside the kernel; worker watchers receive batched `fs-events` messages every microtask tick (coalesced per path).

### 2.7 FdTable (per process, kernel-side)
`open(path, flags, mode) → fd` (start at 3; 0–2 are stdio). Entry: `{ path, inode, flags, position, append }`.
Reads use SharedVFS in workers; the kernel FdTable exists for writes and for `fstat` consistency after rename (fd tracks inode, not path).

## 3. SharedVFS — layout v2

The draft layout (linear scan of 65,536 entries) is too slow for `node_modules`-heavy reads, so v2 adds an
open-addressing **hash index**. All offsets are in bytes; all regions 8-byte aligned.

```text
Region        Offset        Size            Content
HEADER        0             64              16 × Int32 (below)
INDEX         64            524,288         131,072 × Int32 slots (value = entryIndex+1; 0 empty; -1 tombstone)
ENTRIES       524,352       17,825,792      65,536 × 272-byte entries
DATA          18,350,144    capacity-…      append-only file bytes, directory listings, long paths
STAMPS        size-262,144  262,144         65,536 × Int32 last-read stamps (LRU eviction, §3.3)
Total         default 128 MiB (configurable 64–256 MiB)
```

**Header (Int32 index):**
| # | Name | Meaning |
|---|---|---|
| 0 | `SEQ` | seqlock counter: **odd = writer active**, even = stable |
| 1 | `ENTRY_COUNT` | entries ever allocated (high-water mark) |
| 2 | `DATA_USED` | next free byte in DATA (relative) |
| 3 | `WRITER_LOCK` | 0 free / 1 held (kernel only; guards against re-entrancy) |
| 4 | `WASTE_BYTES` | bytes orphaned by overwrite/delete |
| 5 | `TOMBSTONES` | deleted entries |
| 6 | `LAYOUT_VERSION` | `2` |
| 7 | `GENERATION` | increments on each compaction |
| 8 | `VOLUME_SEQ` | MemoryVolume `seq` this mirror reflects |
| 9 | `READ_CLOCK` | logical clock; the writer bumps it per batch, readers copy it into `STAMPS[entry]` on content reads |
| 10 | `RETIRED` | 1 once the kernel stopped mirroring into this buffer (replaced by compaction) |
| 11 | `OVERFLOW` | 1 if a path could not be mirrored (entry table full): a reader miss must ask the kernel (`resolve-lazy-sync`) |
| 12–15 | reserved | |

**Entry (272 bytes, offsets within entry):**
| Off | Type | Field |
|---|---|---|
| 0 | u32 | `flags`: 1 ACTIVE · 2 DIR · 4 SYMLINK · 8 LONG_PATH · 16 LAZY (content not mirrored yet) · 32 EXEC |
| 4 | u32 | `contentOffset` (relative to DATA) |
| 8 | u32 | `contentLength` (file size / symlink target length / dir listing length) |
| 12 | u32 | `mode` |
| 16 | u32 | `pathHash` (FNV-1a 32 of normalised path) |
| 20 | u32 | `inode` |
| 24 | f64 | `mtimeMs` |
| 32 | u16 | `pathLength` |
| 34 | u16 | reserved |
| 36 | 236 B | path bytes (UTF-8). If `LONG_PATH`, bytes 36–43 hold `(offset u32, length u32)` into DATA |

**Directory listing content:** UTF-8 lines `name\ttype\n` where type ∈ `f d l`. Rewritten (append + waste) when children change.

### 3.1 Writer algorithm (kernel, `SharedVFSController.mirror(op)`)
```
lock: WRITER_LOCK must be 0 → set 1
Atomics.add(SEQ, 1)                       // now odd
for each affected path:
  idx = lookup(path) or allocate entry (reuse tombstone if possible)
  if content changed: append bytes to DATA (grow DATA_USED), add old length to WASTE_BYTES
  write entry fields; set ACTIVE last
  update parent dir listing
Atomics.store(VOLUME_SEQ, volume.seq)
Atomics.add(SEQ, 1)                       // even again
WRITER_LOCK = 0
if WASTE_BYTES > 16 MiB or TOMBSTONES > ENTRY_COUNT * 0.25 or DATA full: scheduleCompaction()
```
Implementation notes (S3.1): entry contents (listings, encoded paths/targets) are prepared **before** `SEQ` goes odd, so
the odd window covers only the copies. File content that does not fit in DATA is stored metadata-only (`LAZY`) and
compaction is scheduled; a reader resolves such entries through the kernel like any lazy file. Hard links: every name of
an inode is rewritten when one of them changes. Compaction never runs for fewer than 256 tombstones (avoids thrashing
tiny volumes).

If DATA has no room even after compaction → evict `LAZY`-eligible `node_modules` file contents (mark `LAZY`, keep metadata) using LRU of last-read stamps; workers then fall back to LazyFsClient for those files.

### 3.2 Reader algorithm (worker, `SharedVFSReader.read(path)`)
```
for attempt in 0..63:
  s1 = Atomics.load(SEQ); if s1 odd → spin (Atomics.wait(SEQ, s1, 1ms)) & continue
  idx = probe(INDEX, fnv1a(path)) comparing pathHash then bytes
  if not found → result ENOENT-candidate
  copy entry fields + content bytes into a new Uint8Array (slice)
  s2 = Atomics.compareExchange(SEQ, s1, s1); if s1 === s2 → return result
throw ERR_INTERNAL('SharedVFS contention') // never expected; logged
```
- The recheck is a **read-modify-write**, not `Atomics.load`: on weakly ordered CPUs (ARM64) plain loads may be
  reordered after an acquire load, which tears reads (the S3.2 torture test caught this on Apple Silicon). The CAS
  writes back the value it read, so it never changes `SEQ`, and it is a full barrier.
- The 64 attempts count only attempts that saw a concurrent change. Waiting while `SEQ` is odd is bounded by time
  (1 s total), because a busy writer can keep `SEQ` odd across many short batches.
- Readers copy `READ_CLOCK` into `STAMPS[entry]` when they copy file content (LRU input for §3.3).
ENOENT-candidate is double-checked against the worker **overlay** (own writes) and, if the path is under a lazy
directory, against LazyFsClient before throwing `ENOENT`.

### 3.3 Compaction
Runs on the kernel in chunks of ≤ 8 ms. Builds a fresh layout in a **second SAB** of the same size, then posts
`vfs-remap { sab, generation }` to all workers, which swap their reader views at the next read. Old SAB is released after
all workers ack (or after 2 s). This avoids blocking readers during compaction (FR-3.3).
Details (S3.3): the new buffer is built from MemoryVolume (the truth) in slices targeted at 4 ms; paths changed meanwhile
are replayed (in slices too, until ≤ 256 remain for the swap task). Until the old buffer is released, every mirror is
written to **both** buffers, so a worker that has not processed `vfs-remap` yet still sees fresh data. Workers answer
`vfs-remap-ack { pid, generation }`; the released buffer gets `RETIRED = 1`. Eviction (LRU by `STAMPS`) runs when live data
plus pending content would exceed 90 % of DATA, and evicts promoted lazy-dir files down to 75 %.

### 3.4 Degraded mode (no SAB)
On spawn the worker receives a `VFSBinarySnapshot` (transferred) + `lazyFsPort`. Reads hit the snapshot first,
then `LazyFsClient` (async → only usable by async APIs; sync API on a missing lazy file throws
`ERR_SYNC_UNAVAILABLE` with the path). Kernel broadcasts `vfs-sync` messages carrying changed file bytes (≤ 1 MiB each) so snapshots stay fresh.
Each record is a `VfsSyncFile { path, data, kind?, mode?, mtimeMs?, inode?, size?, target?, omitted? }` (`protocol.ts`):
`data: null` = deleted; files over 1 MiB come with `omitted: true` and no bytes; paths under lazy directories are never
sent (only listed in `paths`, which invalidates the worker's `LazyFsClient` cache). A rename sends the whole moved subtree.

## 4. SyncChannel — blocking RPC

### 4.1 Layout
```text
SLOTS          64 × 16,384 bytes (4,096 Int32 each)
  [0] STATUS   0 IDLE · 1 PENDING · 2 COMPLETE · 3 ERROR · 4 CHUNK (more data follows) · 5 RESPONDING (kernel writing)
  [1] CODE     exit code / errno / chunk index
  [2] LENGTH   payload byte length in this frame
  [3] FLAGS    bit0 JSON payload · bit1 binary payload · bit2 last chunk
  [4] HANDLE   (generation << 16) | slot   (ABA-safe)
  [5..7]       reserved
  [8..4095]    payload (16,352 bytes)
TAIL (after slots)
  FREE_HEAD    Int32: (tag << 16) | slotIndex, -1 = empty
  NEXT[64]     Int32 free-list links
  GENERATIONS[64] Int32
```

### 4.2 Protocol
1. **Acquire** (worker): CAS-pop `FREE_HEAD` using tag increment to avoid ABA. If empty → `Atomics.wait(FREE_HEAD, -1, 50)` and retry (max 5 s → `EAGAIN`).
2. **Request**: worker sets `STATUS = PENDING`, `HANDLE`, then `postMessage({ type: 'sync-call', handle, call })` where `call` is one of: `vfs-write`, `vfs-op`, `spawn-sync`, `stdin-read-sync`, `watch-register`, `resolve-lazy-sync`.
3. **Wait**: `Atomics.wait(slots, base + STATUS, PENDING)` (timeout 30 s for vfs ops; none for `spawn-sync`, which is interruptible via ProcessControl `interruptFlag`).
4. **Respond** (kernel): verify `HANDLE` generation matches (stale handle → drop), write payload; if payload > 16,352 bytes write `CHUNK` frames: worker reads chunk, sets `STATUS = PENDING` again and waits; repeat until `FLAGS.last`.
5. **Release** (worker): increment `GENERATIONS[slot]`, set `STATUS = IDLE`, CAS-push slot to free list.

The kernel **never** calls `Atomics.wait` (forbidden on the main thread); it only stores and `Atomics.notify`.
To learn that a chunk was consumed it uses `Atomics.waitAsync` where available, otherwise it polls with `setTimeout(0)`.

Implementation notes (S3.4):
- Before writing a frame the kernel moves `STATUS` `PENDING → RESPONDING` with a CAS; a worker that times out moves it
  `PENDING → IDLE` with a CAS. Exactly one side wins, so a late reply can never land in a reused slot.
- The free-list tag is the slot's generation (`FREE_HEAD = (GENERATIONS[slot] << 16) | slot`, 15-bit tag): every release
  bumps the generation, so a slot that returns to the head always carries a new tag (ABA-safe without a separate counter).
- Timeouts throw `ETIMEDOUT` (syscall = call kind); an interrupt during `spawn-sync` or `stdin-read-sync` (only those) throws `EINTR`; pool exhaustion throws
  `EAGAIN`. Calls without a kernel handler yet answer `ERR_NOT_SUPPORTED`.

### 4.3 Typed client
```ts
class SyncChannelClient {
  call<T extends SyncCall>(call: T, opts?: { timeoutMs?: number }): SyncResult<T>; // blocks
}
// examples
sync.call({ kind: 'vfs-op', op: { op: 'write', path, data } });           // → { seq }
sync.call({ kind: 'spawn-sync', command: 'git', args: ['--version'], opts }); // → { status, stdout, stderr }
```

## 5. Binary snapshot format (`.nnsnap`)

```text
0   4   magic 'NNSN'
4   2   format version (1)
6   2   flags (bit0 gzip-compressed data region)
8   4   manifest byte length M
12  M   manifest JSON (UTF-8): { createdAt, volumeSeq, lazyDirNames: string[], entries: SnapshotEntry[] }
12+M …  data region (concatenated file bytes)
SnapshotEntry = { p: path, k: 'f'|'d'|'l', m: mode, t: mtimeMs, o?: offset, n?: length, s?: symlinkTarget }
```
- `encodeSnapshot(volume, { exclude: ['node_modules', '.vite', 'dist'] })` produces one `ArrayBuffer` (transferable).
- Decoding builds nodes lazily: file content views share the data buffer (`subarray`) until first write (copy-on-write).

## 6. Lazy filesystem (lean spawn)

`LazyFsServer` (kernel) answers `lazy-read {path}` / `lazy-stat` / `lazy-readdir` (`LazyFsRequest` → `LazyFsResponse`
`lazy-result`, guard-validated, in `protocol.ts`) over a dedicated `MessagePort`
per worker. `LazyFsClient` caches results in the worker for the worker's lifetime and invalidates on `vfs-sync`.
With SAB available, the same mechanism instead **promotes** the requested file into SharedVFS (clears `LAZY`) so the next
process reads it synchronously.

## 7. Persistence (OPFS)

`SnapshotStore.save(instanceId, snapshot)` writes to OPFS via `createSyncAccessHandle()` **inside a dedicated
persistence worker** (sync access handles are worker-only), using write-to-temp + rename for crash safety.
Triggers: 2 s debounce after the last project change, `visibilitychange → hidden`, and `dispose()`.
Restore order at boot: SDK `snapshot` option → OPFS snapshot → `files` option → empty project.

## 8. Tests that must exist (see 15)
- POSIX conformance table tests for every op × error code in §2.4.
- Seqlock torture: 1 writer, 8 readers, 100k ops, zero torn reads (browser test).
- Compaction under load: readers active during compaction, no ENOENT for live files.
- SyncChannel: 64 concurrent callers, chunked 10 MiB payload, stale-handle rejection, timeout path.
- Snapshot round-trip: encode → decode → deep-equal (modes, mtimes, symlinks).
