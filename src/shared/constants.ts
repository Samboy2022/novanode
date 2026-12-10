/**
 * Limits and canonical values (05 §4.2, 07, 08 §8.3, 02 NFR-2, 10 §3, BUILD-PLAN P1.T4.8).
 * One source of truth: subsystems import these instead of repeating numbers.
 */

const KiB = 1024;
const MiB = 1024 * KiB;

// ── Emulated Node (10 §3, FR-6.7, docs/VERSIONS.md §5) ─────────────────────────────────────
/** `process.version` seen by guest code. */
export const NODE_VERSION = 'v22.12.0';
/** `process.versions` (without `novanode`, which is the package version). */
export const NODE_VERSIONS = { node: '22.12.0', v8: '12.4.254', uv: '1.49.0', modules: '127' } as const;
export const NODE_PLATFORM = 'linux';
export const NODE_ARCH = 'x64';
export const NODE_EXEC_PATH = '/usr/local/bin/node';
/** `process.versions.novanode` — the runtime's own package version (10 §3). */
export const NOVANODE_VERSION = '0.1.0';
export const NPM_USER_AGENT = 'npm/10.9.0 node/v22.12.0 novanode';

// ── Processes (08, 02 FR-4) ─────────────────────────────────────────────────────────────────
/** PID of the kernel itself. */
export const KERNEL_PID = 1;
/** First user PID; PIDs are never reused (FR-4.2). */
export const FIRST_PID = 100;
export const MAX_PROCESSES = 32;
export const DEFAULT_POOL_SIZE = 2;
export const MAX_POOL_SIZE = 4;
/** SIGTERM → SIGKILL escalation delay (08 §5). */
export const SIGTERM_GRACE_MS = 2000;
/** Terminal Ctrl-C → SIGKILL escalation delay (08 §5). */
export const SIGINT_ESCALATE_MS = 3000;
/** Max ms between stdout flushes, and max batch size (08 §4). */
export const STDIO_FLUSH_MS = 4;
export const STDIO_BATCH_BYTES = 32 * KiB;
/** Kernel pipe high-water mark (08 §4). */
export const PIPE_HIGH_WATER_BYTES = 64 * KiB;
/** Default `exec` maxBuffer (08 §6). */
export const EXEC_MAX_BUFFER = 1 * MiB;

// ── Filesystem (07, FR-2) ───────────────────────────────────────────────────────────────────
export const MAX_PATH_BYTES = 4096;
export const MAX_SEGMENT_BYTES = 255;
export const MAX_SYMLINK_HOPS = 40;
export const MAX_FDS = 1024;
/** First fd handed out (0–2 are stdio). */
export const FIRST_FD = 3;
/** Accounting overhead per node (07 §2.5). */
export const NODE_OVERHEAD_BYTES = 64;
export const DEFAULT_BUDGET_MB = 512;
export const MAX_BUDGET_MB = 2048;
/** `memory-pressure` threshold (NFR-3). */
export const MEMORY_PRESSURE_RATIO = 0.8;
/** Auto-save debounce (FR-11.2). */
export const AUTOSAVE_DEBOUNCE_MS = 2000;
/** Paths never snapshotted (FR-11.2, 07 §5). */
export const SNAPSHOT_EXCLUDES = ['node_modules', '.vite', 'dist'] as const;

// ── SharedVFS layout v2 (07 §3, ADR 0001) ──────────────────────────────────────────────────
export const SHARED_VFS_LAYOUT_VERSION = 2;
export const SHARED_VFS_HEADER_BYTES = 64;
export const SHARED_VFS_INDEX_SLOTS = 131_072;
export const MAX_ENTRIES = 65_536;
export const ENTRY_BYTES = 272;
export const ENTRY_INLINE_PATH_BYTES = 236;
export const DEFAULT_SHARED_VFS_MB = 128;
export const MIN_SHARED_VFS_MB = 64;
export const MAX_SHARED_VFS_MB = 256;
/** Compaction triggers (FR-3.3). */
export const COMPACT_WASTE_BYTES = 16 * MiB;
export const COMPACT_TOMBSTONE_RATIO = 0.25;
/** Kernel work slice before yielding (05 §10). */
export const KERNEL_SLICE_MS = 8;
/** Compaction never runs for fewer tombstones than this (avoids thrashing tiny volumes). */
export const MIN_COMPACT_TOMBSTONES = 256;
/** How long the old buffer stays mirrored after `vfs-remap` if not every worker acknowledged. */
export const REMAP_RELEASE_MS = 2000;
/** Eviction runs when live data would exceed this share of DATA, and evicts down to the target. */
export const EVICT_HIGH_RATIO = 0.9;
export const EVICT_TARGET_RATIO = 0.75;
/** Compaction slices stop after this long, leaving headroom under the 8 ms kernel budget. */
export const COMPACT_SLICE_TARGET_MS = KERNEL_SLICE_MS / 2;
/** Paths still dirty at the end of compaction that may be replayed inside the swap task. */
export const MAX_SWAP_REPLAY = 256;

// ── SyncChannel (07 §4) ────────────────────────────────────────────────────────────────────
export const SLOT_COUNT = 64;
export const SLOT_BYTES = 16 * KiB;
/** Int32 header words per slot before the payload (`[8..]`). */
export const SLOT_HEADER_INTS = 8;
export const SLOT_PAYLOAD_BYTES = SLOT_BYTES - SLOT_HEADER_INTS * 4;
export const SYNC_VFS_TIMEOUT_MS = 30_000;
export const SYNC_ACQUIRE_TIMEOUT_MS = 5_000;
/** `ProcessControl` region per process (05 §4.2). */
export const PROCESS_CONTROL_BYTES = 4 * KiB;

// ── Networking (11, FR-7) ──────────────────────────────────────────────────────────────────
export const MAX_PORTS = 64;
/** `listen(0)` picks the first free port from here (FR-7.2). */
export const FIRST_AUTO_PORT = 3000;
export const MAX_BODY_BYTES = 50 * MiB;
export const CHUNK_BYTES = 64 * KiB;
export const PROXY_HEAD_TIMEOUT_MS = 30_000;
export const PROXY_IDLE_TIMEOUT_MS = 5 * 60_000;
export const MAX_INFLIGHT_PER_PORT = 64;
export const SW_NEED_PORT_TIMEOUT_MS = 3000;
export const RELAY_KEEPALIVE_MS = 20_000;
export const CLIENT_CLAIMS_LRU = 512;

// ── Protocol validation caps (08 §8.3, ADR 0005) ───────────────────────────────────────────
export const MAX_MESSAGE_STRING = 1 * MiB;
export const MAX_URL_LENGTH = 8 * KiB;
export const MAX_HEADER_PAIRS = 256;
export const MAX_MESSAGE_ARRAY = 65_536;
export const MAX_MESSAGE_BYTES = 64 * MiB;
export const MAX_MESSAGE_DEPTH = 32;

// ── Packages (12) ──────────────────────────────────────────────────────────────────────────
export const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org';
export const DEFAULT_WASM_CDN_URL = 'https://cdn.jsdelivr.net/npm';
export const REGISTRY_CONCURRENCY = 12;
export const METADATA_TTL_MS = 10 * 60_000;
export const TARBALL_CACHE_BYTES = 1024 * MiB;
export const EXTRACT_BATCH_FILES = 500;

// ── Logging (FR-14) ────────────────────────────────────────────────────────────────────────
export const CRASH_REPORT_LOG_LINES = 200;

// ── Script engine (09) ─────────────────────────────────────────────────────────────────────
/** Bump to invalidate every cached transform (09 §4.6, S5.5 AC3). */
export const TRANSFORMER_VERSION = 1;
/** In-worker transform cache size (tier 1, 09 §4.6). */
export const TRANSFORM_CACHE_ENTRIES = 2000;
/** IndexedDB transform cache budget (tier 2, 09 §4.6). */
export const TRANSFORM_IDB_BYTES = 100 * MiB;
/** IndexedDB database holding the shared transform cache (05 §4.4). */
export const TRANSFORM_IDB_NAME = 'nn-transform';
