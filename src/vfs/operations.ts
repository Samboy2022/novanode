/**
 * The ten `VfsOp` implementations (07 §2.4, S2.2). Linux semantics, Node error shapes (syscall
 * names and paths match real Node `fs`; see `tests/fixtures/node-reference/vfs-ops.json`).
 *
 * Every function mutates only through `VolumeCore` primitives, so the caller can roll back.
 * Each returns the watcher changes it caused (07 §2.6): content → `change`, create/delete/rename → `rename`.
 */
import { systemError, type SystemError, type SystemErrorCode } from '../shared/errors';
import { posix } from '../shared/path';
import type { VfsOp } from '../shared/vfs-types';
import { PERM_MASK, S_IFMT, createDir, createFile, createSymlink, isCharDevice, type DirNode, type VFSNode } from './nodes';
import type { VolumeCore } from './volume-core';

/** Caller identity and defaults for one op (07 §2.1). */
export interface OpContext {
  /** 1 = kernel/SDK. */
  pid: number;
  uid: number;
  umask: number;
  /** Base for relative paths (default `/project`). */
  cwd?: string;
}

/** A watcher-visible change (07 §2.6). Paths are physical (symlinks expanded). */
export interface Change {
  type: 'change' | 'rename';
  path: string;
}

/** What one op did. */
export interface OpOutcome {
  changes: Change[];
  /** `mkdir` with `recursive`: first directory created (as Node returns it). */
  created?: string;
  /** `rename`: physical source and destination paths (FdTable follows them). */
  renamed?: { from: string; to: string };
}

const EMPTY = new Uint8Array(0);

const childPath = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`);

/** Re-throws a lookup error with Node's (path, dest) pair for two-path syscalls. */
function twoPath<T>(syscall: string, path: string, dest: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    const err = e as SystemError;
    if (typeof err.code === 'string' && typeof err.errno === 'number' && err.syscall !== undefined) {
      throw systemError(err.code as SystemErrorCode, syscall, path, dest);
    }
    throw e;
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/** Applies one op. Throws Node-shaped errors; the caller rolls back on throw. */
export function applyOp(core: VolumeCore, op: VfsOp, ctx: OpContext): OpOutcome {
  const cwd = ctx.cwd;
  switch (op.op) {
    case 'write':
      return writeOp(core, op.path, op.data, op.flag ?? 'w', op.mode ?? 0o666, ctx);
    case 'mkdir':
      return mkdirOp(core, op.path, op.recursive, op.mode ?? 0o777, ctx);
    case 'rm':
      return rmOp(core, op.path, op.recursive, op.force, cwd);
    case 'rmdir':
      return rmdirOp(core, op.path, cwd);
    case 'rename':
      return renameOp(core, op.from, op.to, cwd);
    case 'symlink':
      return symlinkOp(core, op.target, op.path, cwd);
    case 'link':
      return linkOp(core, op.existing, op.path, cwd);
    case 'chmod': {
      const { node, path } = core.existing(op.path, true, 'chmod', cwd);
      core.setFields(node, { mode: (node.mode & S_IFMT) | (op.mode & PERM_MASK), ctimeMs: core.tick() });
      return { changes: [{ type: 'change', path }] };
    }
    case 'utimes': {
      const { node, path } = core.existing(op.path, true, 'utime', cwd);
      core.setFields(node, { atimeMs: op.atimeMs, mtimeMs: op.mtimeMs, ctimeMs: core.tick() });
      return { changes: [{ type: 'change', path }] };
    }
    case 'truncate':
      return truncateOp(core, op.path, op.len, cwd);
    default: {
      const never: never = op;
      throw new TypeError(`Unknown VfsOp ${JSON.stringify((never as { op: unknown }).op)}`);
    }
  }
}

function writeOp(core: VolumeCore, path: string, data: Uint8Array, flag: 'w' | 'a' | 'wx', mode: number, ctx: OpContext): OpOutcome {
  if (flag === 'wx') {
    // O_CREAT|O_EXCL fails on any existing entry, including a dangling symlink.
    const r = core.resolve(path, false, 'open', ctx.cwd);
    if (r.node) throw systemError('EEXIST', 'open', path);
  }
  const r = core.resolve(path, true, 'open', ctx.cwd);
  const t = core.tick();
  if (!r.node) {
    if (r.trailingSlash) throw systemError('EISDIR', 'open', path);
    const file = createFile(core.inodes.allocate(), mode & ~ctx.umask, t, data);
    core.attachNew(r.parent!, r.name, file);
    core.touchDir(r.parent!, t);
    const changes: Change[] = [{ type: 'rename', path: r.path }];
    if (data.byteLength > 0) changes.push({ type: 'change', path: r.path });
    return { changes };
  }
  const node = r.node;
  if (node.kind === 'dir') throw systemError('EISDIR', 'open', path);
  if (node.kind !== 'file') throw systemError('EINVAL', 'open', path);
  if (isCharDevice(node)) return { changes: [] }; // /dev/null & co: writes are discarded
  core.setContent(node, flag === 'a' ? concat(node.content, data) : data);
  core.setFields(node, { mtimeMs: t, ctimeMs: t });
  return { changes: [{ type: 'change', path: r.path }] };
}

function mkdirOp(core: VolumeCore, path: string, recursive: boolean, mode: number, ctx: OpContext): OpOutcome {
  const perm = mode & ~ctx.umask & PERM_MASK;
  if (!recursive) {
    const r = core.resolve(path, false, 'mkdir', ctx.cwd);
    if (r.node) throw systemError('EEXIST', 'mkdir', path);
    const t = core.tick();
    core.attachNew(r.parent!, r.name, createDir(core.inodes.allocate(), perm, t));
    core.touchDir(r.parent!, t);
    return { changes: [{ type: 'rename', path: r.path }] };
  }
  // Recursive: walk the lexical prefixes, like Node, so `created` is reported as the caller wrote it.
  const absolute = posix.normalize(path.startsWith('/') ? path : `${ctx.cwd ?? '/project'}/${path}`);
  const parts = absolute.split('/').filter(Boolean);
  const changes: Change[] = [];
  let created: string | undefined;
  for (let i = 1; i <= parts.length; i++) {
    const prefix = `/${parts.slice(0, i).join('/')}`;
    const isLast = i === parts.length;
    let r;
    try {
      r = core.resolve(prefix, true, 'mkdir');
    } catch (e) {
      const code = (e as SystemError).code;
      if (code === 'ENOTDIR' || code === 'ENOENT' || code === 'ELOOP') throw systemError(code, 'mkdir', path);
      throw e;
    }
    if (r.node) {
      if (r.node.kind === 'dir') continue;
      throw systemError(isLast ? 'EEXIST' : 'ENOTDIR', 'mkdir', path);
    }
    const t = core.tick();
    core.attachNew(r.parent!, r.name, createDir(core.inodes.allocate(), perm, t));
    core.touchDir(r.parent!, t);
    changes.push({ type: 'rename', path: r.path });
    created ??= prefix;
  }
  return created === undefined ? { changes } : { changes, created };
}

/** Removes a subtree bottom-up, recording a `rename` for every path. */
function removeTree(core: VolumeCore, dir: DirNode, name: string, path: string, changes: Change[]): void {
  const node = dir.children.get(name)!;
  if (node.kind === 'dir') {
    for (const child of [...node.children.keys()]) removeTree(core, node, child, childPath(path, child), changes);
  }
  core.detach(dir, name);
  changes.push({ type: 'rename', path });
}

function rmOp(core: VolumeCore, path: string, recursive: boolean, force: boolean, cwd?: string): OpOutcome {
  let r;
  try {
    r = core.resolve(path, false, 'lstat', cwd);
  } catch (e) {
    if (force && (e as SystemError).code === 'ENOENT') return { changes: [] };
    throw e;
  }
  if (!r.node) {
    if (force) return { changes: [] };
    throw systemError('ENOENT', 'lstat', path);
  }
  if (!r.parent) throw systemError('EPERM', 'rm', path);
  if (r.node.kind === 'dir' && !recursive) throw systemError('EISDIR', 'rm', path);
  const changes: Change[] = [];
  removeTree(core, r.parent, r.name, r.path, changes);
  core.touchDir(r.parent, core.tick());
  return { changes };
}

function rmdirOp(core: VolumeCore, path: string, cwd?: string): OpOutcome {
  const r = core.existing(path, false, 'rmdir', cwd);
  if (r.node.kind !== 'dir') throw systemError('ENOTDIR', 'rmdir', path);
  if (!r.parent) throw systemError('EPERM', 'rmdir', path);
  if (r.node.children.size > 0) throw systemError('ENOTEMPTY', 'rmdir', path);
  core.detach(r.parent, r.name);
  core.touchDir(r.parent, core.tick());
  return { changes: [{ type: 'rename', path: r.path }] };
}

function renameOp(core: VolumeCore, from: string, to: string, cwd?: string): OpOutcome {
  const s = twoPath('rename', from, to, () => core.resolve(from, false, 'rename', cwd));
  if (!s.node) throw systemError('ENOENT', 'rename', from, to);
  const d = twoPath('rename', from, to, () => core.resolve(to, false, 'rename', cwd));
  if (!s.parent || !d.parent) throw systemError('EBUSY', 'rename', from, to);
  if (s.node === d.node) return { changes: [] };
  if (s.node.kind === 'dir' && (d.path === s.path || d.path.startsWith(`${s.path}/`))) {
    throw systemError('EINVAL', 'rename', from, to);
  }
  if (d.node) {
    if (s.node.kind === 'dir') {
      if (d.node.kind !== 'dir') throw systemError('ENOTDIR', 'rename', from, to);
      if (d.node.children.size > 0) throw systemError('ENOTEMPTY', 'rename', from, to);
    } else if (d.node.kind === 'dir') {
      throw systemError('EISDIR', 'rename', from, to);
    }
    core.detach(d.parent, d.name);
  }
  const t = core.tick();
  core.move(s.parent, s.name, d.parent, d.name);
  core.setFields(s.node, { ctimeMs: t });
  core.touchDir(s.parent, t);
  if (d.parent !== s.parent) core.touchDir(d.parent, t);
  return {
    changes: [{ type: 'rename', path: s.path }, { type: 'rename', path: d.path }],
    renamed: { from: s.path, to: d.path },
  };
}

function symlinkOp(core: VolumeCore, target: string, path: string, cwd?: string): OpOutcome {
  const r = twoPath('symlink', target, path, () => core.resolve(path, false, 'symlink', cwd));
  if (r.node) throw systemError('EEXIST', 'symlink', target, path);
  const t = core.tick();
  core.attachNew(r.parent!, r.name, createSymlink(core.inodes.allocate(), target, t));
  core.touchDir(r.parent!, t);
  return { changes: [{ type: 'rename', path: r.path }] };
}

function linkOp(core: VolumeCore, existing: string, path: string, cwd?: string): OpOutcome {
  const s = twoPath('link', existing, path, () => core.resolve(existing, false, 'link', cwd));
  if (!s.node) throw systemError('ENOENT', 'link', existing, path);
  if (s.node.kind === 'dir') throw systemError('EPERM', 'link', existing, path);
  const d = twoPath('link', existing, path, () => core.resolve(path, false, 'link', cwd));
  if (d.node) throw systemError('EEXIST', 'link', existing, path);
  const t = core.tick();
  core.attachLink(d.parent!, d.name, s.node);
  core.setFields(s.node, { ctimeMs: t });
  core.touchDir(d.parent!, t);
  return { changes: [{ type: 'rename', path: d.path }] };
}

function truncateOp(core: VolumeCore, path: string, len: number, cwd?: string): OpOutcome {
  const { node, path: real } = core.existing(path, true, 'open', cwd);
  if (node.kind === 'dir') throw systemError('EISDIR', 'open', path);
  if (node.kind !== 'file' || !Number.isInteger(len) || len < 0) throw systemError('EINVAL', 'ftruncate', path);
  if (isCharDevice(node)) return { changes: [] };
  const content = len <= node.content.byteLength ? node.content.subarray(0, len) : (() => {
    const grown = new Uint8Array(len);
    grown.set(node.content, 0);
    return grown;
  })();
  const t = core.tick();
  core.setContent(node, len === 0 ? EMPTY : content);
  core.setFields(node, { mtimeMs: t, ctimeMs: t });
  return { changes: [{ type: 'change', path: real }] };
}

/** The node currently reachable at `path` without following a final symlink, or null (FdTable). */
export function nodeAt(core: VolumeCore, path: string): VFSNode | null {
  try {
    return core.resolve(path, false, 'open').node;
  } catch {
    return null;
  }
}

