/**
 * Internal state of a `MemoryVolume` plus the journaled primitives every mutation goes through
 * (S2.2). Each primitive records an undo closure while a journal is open, so a failed op or
 * `applyBatch` rolls back exactly, without copying the tree (04 S2.2 "undo log").
 *
 * Accounting (07 §2.5): `bytes` = Σ file content bytes + 64 B per node. Hard-linked files count once.
 */
import { NODE_OVERHEAD_BYTES } from '../shared/constants';
import { systemError } from '../shared/errors';
import { DEFAULT_CWD } from '../shared/path';
import { InodeAllocator, type DirNode, type FileNode, type VFSNode } from './nodes';
import { walk, type Resolved } from './path-walk';

type Undo = () => void;
type TimeFields = Partial<Pick<VFSNode, 'atimeMs' | 'mtimeMs' | 'ctimeMs' | 'mode'>>;

/** State and primitives shared by `MemoryVolume`, `operations.ts` and `FdTable`. */
export class VolumeCore {
  readonly inodes = new InodeAllocator();
  readonly root: DirNode;
  bytes = 0;
  files = 0;
  dirs = 0;
  symlinks = 0;
  private lastTime = 0;
  private journal: Undo[] | null = null;

  constructor(private readonly now: () => number) {
    this.root = { kind: 'dir', inode: this.inodes.allocate(), mode: 0o040755, uid: 1000, gid: 1000, atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0, nlink: 2, children: new Map() };
    const t = this.tick();
    this.root.atimeMs = this.root.mtimeMs = this.root.ctimeMs = this.root.birthtimeMs = t;
    this.count(this.root, +1);
  }

  /** Monotonic clock `max(now, last + 1)` (07 §2.4). */
  tick(): number {
    const t = Math.max(this.now(), this.lastTime + 1);
    this.lastTime = t;
    return t;
  }

  // ── Journal ──────────────────────────────────────────────────────────────────────────────

  /** Starts recording undo steps. Nested calls are not supported (batches use one journal). */
  begin(): void {
    if (this.journal) throw new Error('VolumeCore: journal already open');
    this.journal = [];
  }

  /** Keeps all changes made since {@link begin}. */
  commit(): void {
    this.journal = null;
  }

  /** Reverts all changes made since {@link begin}, newest first. */
  rollback(): void {
    const steps = this.journal ?? [];
    this.journal = null;
    for (let i = steps.length - 1; i >= 0; i--) steps[i]!();
  }

  private record(undo: Undo): void {
    this.journal?.push(undo);
  }

  // ── Accounting ───────────────────────────────────────────────────────────────────────────

  private count(node: VFSNode, sign: 1 | -1): void {
    this.bytes += sign * (NODE_OVERHEAD_BYTES + (node.kind === 'file' ? node.content.byteLength : 0));
    if (node.kind === 'file') this.files += sign;
    else if (node.kind === 'dir') this.dirs += sign;
    else this.symlinks += sign;
  }

  // ── Primitives ───────────────────────────────────────────────────────────────────────────

  /** Adds a brand-new node (counted in usage) under `dir/name`. */
  attachNew(dir: DirNode, name: string, node: VFSNode): void {
    dir.children.set(name, node);
    if (node.kind === 'dir') dir.nlink++;
    this.count(node, +1);
    this.record(() => {
      dir.children.delete(name);
      if (node.kind === 'dir') dir.nlink--;
      this.count(node, -1);
    });
  }

  /** Adds another name for an existing file or symlink (hard link): `nlink++`, no new bytes. */
  attachLink(dir: DirNode, name: string, node: VFSNode): void {
    dir.children.set(name, node);
    node.nlink++;
    this.record(() => {
      dir.children.delete(name);
      node.nlink--;
    });
  }

  /** Removes `dir/name`. Files/symlinks leave usage when their last name goes; dirs immediately. */
  detach(dir: DirNode, name: string): VFSNode {
    const node = dir.children.get(name);
    if (!node) throw new Error(`VolumeCore.detach: ${name} missing`);
    dir.children.delete(name);
    let uncounted = false;
    if (node.kind === 'dir') {
      dir.nlink--;
      this.count(node, -1);
      uncounted = true;
    } else {
      node.nlink--;
      if (node.nlink === 0) {
        this.count(node, -1);
        uncounted = true;
      }
    }
    this.record(() => {
      dir.children.set(name, node);
      if (node.kind === 'dir') dir.nlink++;
      else node.nlink++;
      if (uncounted) this.count(node, +1);
    });
    return node;
  }

  /** Moves an entry between directories (rename). Usage is unchanged. */
  move(fromDir: DirNode, fromName: string, toDir: DirNode, toName: string): void {
    const node = fromDir.children.get(fromName)!;
    fromDir.children.delete(fromName);
    toDir.children.set(toName, node);
    if (node.kind === 'dir' && fromDir !== toDir) {
      fromDir.nlink--;
      toDir.nlink++;
    }
    this.record(() => {
      toDir.children.delete(toName);
      fromDir.children.set(fromName, node);
      if (node.kind === 'dir' && fromDir !== toDir) {
        fromDir.nlink++;
        toDir.nlink--;
      }
    });
  }

  /** Replaces a file's content (never mutates the old array). */
  setContent(file: FileNode, content: Uint8Array): void {
    const prev = file.content;
    file.content = content;
    this.bytes += content.byteLength - prev.byteLength;
    this.record(() => {
      this.bytes += prev.byteLength - file.content.byteLength;
      file.content = prev;
    });
  }

  /** Sets times / mode on a node. */
  setFields(node: VFSNode, fields: TimeFields): void {
    const prev: TimeFields = {};
    for (const key of Object.keys(fields) as Array<keyof TimeFields>) prev[key] = node[key];
    Object.assign(node, fields);
    this.record(() => Object.assign(node, prev));
  }

  /** Marks a directory's listing as changed (mtime + ctime). */
  touchDir(dir: DirNode, t: number): void {
    this.setFields(dir, { mtimeMs: t, ctimeMs: t });
  }

  // ── Lookup ───────────────────────────────────────────────────────────────────────────────

  /** Looks up a path (absolute or relative to `cwd`). */
  resolve(path: string, follow: boolean, syscall: string, cwd = DEFAULT_CWD, display = path): Resolved {
    return walk(this.root, path, cwd, follow, { syscall, display });
  }

  /** Looks up an existing node or throws `ENOENT` (and `ENOTDIR` for `file/`). */
  existing(path: string, follow: boolean, syscall: string, cwd = DEFAULT_CWD): Resolved & { node: VFSNode } {
    const r = this.resolve(path, follow, syscall, cwd);
    if (!r.node) throw systemError('ENOENT', syscall, path);
    if (r.trailingSlash && r.node.kind !== 'dir') throw systemError('ENOTDIR', syscall, path);
    return r as Resolved & { node: VFSNode };
  }
}
