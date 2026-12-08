/**
 * WebContainers-compatible file trees (FR-2.6, FR-2.7, S2.5):
 * `{ src: { directory: { 'main.tsx': { file: { contents: '…' } } } }, link: { file: { symlink: 'src' } } }`.
 * `mountTree` turns a tree into one atomic batch; `exportTree` reads a subtree back into the same shape.
 */
import { nodeCodedError } from '../shared/errors';
import { utf8Encode } from '../shared/encoding';
import { DEFAULT_CWD } from '../shared/path';
import type { VfsOp } from '../shared/vfs-types';
import type { MemoryVolume, OpContext, OpResult } from './memory-volume';

export interface TreeFile {
  file: { contents: string | Uint8Array };
}
export interface TreeSymlink {
  file: { symlink: string };
}
export interface TreeDirectory {
  directory: FileSystemTree;
}
/** The WebContainers `FileSystemTree` shape. */
export interface FileSystemTree {
  [name: string]: TreeFile | TreeSymlink | TreeDirectory;
}

export interface ExportOptions {
  /** `auto` (default): strings for valid UTF-8, `Uint8Array` otherwise. */
  encoding?: 'auto' | 'utf8' | 'binary';
  /** Entry names to skip at any depth (e.g. `node_modules`). */
  exclude?: readonly string[];
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const lenientUtf8 = new TextDecoder('utf-8', { ignoreBOM: true });

function checkName(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
    throw nodeCodedError('ERR_INVALID_ARG_VALUE', { name: 'tree', reason: `contains an invalid entry name`, received: JSON.stringify(name) });
  }
}

/** Converts a tree into the ops that create it under `at` (parents before children). */
export function treeToOps(tree: FileSystemTree, at: string = DEFAULT_CWD): VfsOp[] {
  const ops: VfsOp[] = [{ op: 'mkdir', path: at, recursive: true }];
  const walk = (t: FileSystemTree, dir: string) => {
    for (const [name, entry] of Object.entries(t)) {
      checkName(name);
      const path = dir === '/' ? `/${name}` : `${dir}/${name}`;
      if ('directory' in entry) {
        ops.push({ op: 'mkdir', path, recursive: true });
        walk(entry.directory, path);
      } else if ('symlink' in entry.file) {
        ops.push({ op: 'symlink', target: entry.file.symlink, path });
      } else {
        const c = entry.file.contents;
        ops.push({ op: 'write', path, data: typeof c === 'string' ? utf8Encode(c) : c });
      }
    }
  };
  walk(tree, at);
  return ops;
}

/** Mounts a tree atomically (`runtime.fs.mount`). */
export function mountTree(volume: MemoryVolume, tree: FileSystemTree, opts: { at?: string; ctx?: OpContext } = {}): OpResult[] {
  return volume.applyBatch(treeToOps(tree, opts.at), opts.ctx);
}

/** Reads `path` (a directory) back into a tree (`runtime.fs.export`). */
export function exportTree(volume: MemoryVolume, path: string = DEFAULT_CWD, opts: ExportOptions = {}): FileSystemTree {
  const encoding = opts.encoding ?? 'auto';
  const exclude = new Set(opts.exclude ?? []);
  const read = (dir: string): FileSystemTree => {
    const out: FileSystemTree = {};
    for (const d of volume.readdir(dir, true)) {
      if (exclude.has(d.name)) continue;
      const p = dir === '/' ? `/${d.name}` : `${dir}/${d.name}`;
      if (d.kind === 'dir') out[d.name] = { directory: read(p) };
      else if (d.kind === 'symlink') out[d.name] = { file: { symlink: volume.readlink(p) } };
      else {
        const bytes = volume.readFile(p);
        let contents: string | Uint8Array;
        if (encoding === 'binary') contents = bytes.slice();
        else if (encoding === 'utf8') contents = lenientUtf8.decode(bytes);
        else {
          try {
            contents = strictUtf8.decode(bytes);
          } catch {
            contents = bytes.slice();
          }
        }
        out[d.name] = { file: { contents } };
      }
    }
    return out;
  };
  return read(volume.realpath(path));
}
