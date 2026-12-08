/**
 * Binary snapshot format `.nnsnap` (07 §5, S2.5).
 *
 * ```text
 * 0   4   magic 'NNSN'
 * 4   2   format version (1)                 little-endian
 * 6   2   flags (bit0 = gzip-compressed data region)
 * 8   4   manifest byte length M             little-endian
 * 12  M   manifest JSON (UTF-8): { createdAt, volumeSeq, lazyDirNames, entries }
 * 12+M …  data region (concatenated file bytes)
 * SnapshotEntry = { p: path, k: 'f'|'d'|'l', m: mode, t: mtimeMs, o?: offset, n?: length, s?: symlinkTarget }
 * ```
 * One `ArrayBuffer` (transferable). Entries are parents-first. `/dev` and `/proc` are runtime-generated
 * and never stored. Excluded names (default none; the SDK passes `node_modules`, `.vite`, `dist`) are
 * skipped at any depth; excluded directories are listed in `lazyDirNames` (lean spawn, 07 §6).
 */
import { novaError } from '../shared/errors';
import { S_IFMT, type DirNode, type VFSNode } from './nodes';

/** An encoded snapshot. */
export type VFSBinarySnapshot = ArrayBuffer;

export interface SnapshotEntry {
  p: string;
  k: 'f' | 'd' | 'l';
  m: number;
  t: number;
  o?: number;
  n?: number;
  s?: string;
}

export interface SnapshotManifest {
  createdAt: number;
  volumeSeq: number;
  /** Absolute paths of excluded directories (fetched lazily by workers). */
  lazyDirNames: string[];
  entries: SnapshotEntry[];
}

export interface EncodeOptions {
  /** Entry names skipped at any depth, e.g. `['node_modules', '.vite', 'dist']`. */
  exclude?: readonly string[];
  /** Return false to skip a path (and its subtree). */
  filter?: (path: string) => boolean;
  now?: () => number;
}

/** What the encoder needs from a volume. */
export interface SnapshotSource {
  readonly seq: number;
  readonly core: { readonly root: DirNode };
}

export const SNAPSHOT_MAGIC = 'NNSN';
export const SNAPSHOT_VERSION = 1;
export const SNAPSHOT_FLAG_GZIP = 1;
const HEADER_BYTES = 12;
/** Runtime-generated top-level directories that snapshots never contain. */
export const SNAPSHOT_SKIP_ROOTS: ReadonlySet<string> = new Set(['dev', 'proc']);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const join = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
const kindLetter = (n: VFSNode): SnapshotEntry['k'] => (n.kind === 'file' ? 'f' : n.kind === 'dir' ? 'd' : 'l');

/** Encodes a volume into one transferable `ArrayBuffer` (07 §5). */
export function encodeSnapshot(volume: SnapshotSource, opts: EncodeOptions = {}): VFSBinarySnapshot {
  const exclude = new Set(opts.exclude ?? []);
  const entries: SnapshotEntry[] = [];
  const lazyDirNames: string[] = [];
  const contents: Uint8Array[] = [];
  let dataBytes = 0;

  const visit = (dir: DirNode, dirPath: string) => {
    for (const name of [...dir.children.keys()].sort()) {
      if (dirPath === '/' && SNAPSHOT_SKIP_ROOTS.has(name)) continue;
      const node = dir.children.get(name)!;
      const path = join(dirPath, name);
      if (exclude.has(name)) {
        if (node.kind === 'dir') lazyDirNames.push(path);
        continue;
      }
      if (opts.filter && !opts.filter(path)) continue;
      const entry: SnapshotEntry = { p: path, k: kindLetter(node), m: node.mode, t: node.mtimeMs };
      if (node.kind === 'file') {
        entry.o = dataBytes;
        entry.n = node.content.byteLength;
        contents.push(node.content);
        dataBytes += node.content.byteLength;
      } else if (node.kind === 'symlink') {
        entry.s = node.target;
      }
      entries.push(entry);
      if (node.kind === 'dir') visit(node, path);
    }
  };
  const root = volume.core.root;
  entries.push({ p: '/', k: 'd', m: root.mode, t: root.mtimeMs });
  visit(root, '/');

  const manifest: SnapshotManifest = { createdAt: (opts.now ?? Date.now)(), volumeSeq: volume.seq, lazyDirNames, entries };
  const manifestBytes = encoder.encode(JSON.stringify(manifest));
  const buffer = new ArrayBuffer(HEADER_BYTES + manifestBytes.byteLength + dataBytes);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  bytes.set(encoder.encode(SNAPSHOT_MAGIC), 0);
  view.setUint16(4, SNAPSHOT_VERSION, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, manifestBytes.byteLength, true);
  bytes.set(manifestBytes, HEADER_BYTES);
  let at = HEADER_BYTES + manifestBytes.byteLength;
  for (const c of contents) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return buffer;
}

function invalid(reason: string): never {
  throw novaError('ERR_INVALID_ARG_VALUE', { name: 'snapshot', reason: `is not a valid .nnsnap (${reason})`, received: 'ArrayBuffer' });
}

/** Decoded snapshot: manifest plus a view of the data region (file contents are subarrays of it). */
export interface DecodedSnapshot {
  manifest: SnapshotManifest;
  data: Uint8Array;
}

/** Parses and validates a snapshot. Throws on malformed input; never trusts offsets or paths. */
export function decodeSnapshot(buffer: VFSBinarySnapshot): DecodedSnapshot {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < HEADER_BYTES) invalid('too short');
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  if (decoder.decode(bytes.subarray(0, 4)) !== SNAPSHOT_MAGIC) invalid('bad magic');
  const version = view.getUint16(4, true);
  if (version !== SNAPSHOT_VERSION) invalid(`unsupported version ${version}`);
  const flags = view.getUint16(6, true);
  if (flags & SNAPSHOT_FLAG_GZIP) throw novaError('ERR_NOT_SUPPORTED', { api: 'Decoding a gzip-compressed snapshot synchronously' });
  const m = view.getUint32(8, true);
  if (HEADER_BYTES + m > buffer.byteLength) invalid('manifest out of range');
  let manifest: SnapshotManifest;
  try {
    manifest = JSON.parse(decoder.decode(bytes.subarray(HEADER_BYTES, HEADER_BYTES + m))) as SnapshotManifest;
  } catch {
    invalid('manifest is not JSON');
  }
  const data = bytes.subarray(HEADER_BYTES + m);
  if (!manifest || !Array.isArray(manifest.entries) || !Array.isArray(manifest.lazyDirNames)) invalid('bad manifest');
  if (typeof manifest.volumeSeq !== 'number' || typeof manifest.createdAt !== 'number') invalid('bad manifest header');
  for (const e of manifest.entries) {
    if (!e || typeof e.p !== 'string' || !e.p.startsWith('/') || e.p.split('/').some((s) => s === '..' || s === '.')) invalid('bad entry path');
    if (e.k !== 'f' && e.k !== 'd' && e.k !== 'l') invalid(`bad entry kind at ${e.p}`);
    if (typeof e.m !== 'number' || typeof e.t !== 'number') invalid(`bad entry at ${e.p}`);
    const expectedType = e.k === 'f' ? [0o100000, 0o020000] : e.k === 'd' ? [0o040000] : [0o120000];
    if (!expectedType.includes(e.m & S_IFMT)) invalid(`mode does not match kind at ${e.p}`);
    if (e.k === 'f' && (!Number.isInteger(e.o) || !Number.isInteger(e.n) || e.o! < 0 || e.n! < 0 || e.o! + e.n! > data.byteLength)) {
      invalid(`content out of range at ${e.p}`);
    }
    if (e.k === 'l' && typeof e.s !== 'string') invalid(`missing symlink target at ${e.p}`);
  }
  return { manifest, data };
}
