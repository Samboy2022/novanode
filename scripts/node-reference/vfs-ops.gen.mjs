// @ts-check
/**
 * Expected results of every VfsOp × error pair (07 §2.4, S2.2 AC1) from real Node `fs`.
 * Each case runs on a fresh fixture in a temp dir; we record either the error (code, syscall,
 * paths relative to the fixture root) or the resulting tree. Paths in ops start with `/` and are
 * relative to the fixture root; the browser test replays them under a volume directory.
 *
 * Fixture:  /f "hello" · /d/ (with /d/x "x") · /e/ (empty) · /l → f · /dl → d · /broken → nope
 */
import * as fs from 'node:fs';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const FIXTURE = [
  { path: '/f', kind: 'file', content: 'hello' },
  { path: '/d', kind: 'dir' },
  { path: '/d/x', kind: 'file', content: 'x' },
  { path: '/e', kind: 'dir' },
  { path: '/l', kind: 'symlink', target: 'f' },
  { path: '/dl', kind: 'symlink', target: 'd' },
  { path: '/broken', kind: 'symlink', target: 'nope' },
];

/** @typedef {{ op: string, [k: string]: unknown }} Op */
/** @type {Op[]} */
export const OPS = [
  // write
  { op: 'write', path: '/n', data: 'new', flag: 'w' },
  { op: 'write', path: '/f', data: 'over', flag: 'w' },
  { op: 'write', path: '/d', data: 'x', flag: 'w' },
  { op: 'write', path: '/m/n', data: 'x', flag: 'w' },
  { op: 'write', path: '/f/x', data: 'x', flag: 'w' },
  { op: 'write', path: '/f', data: 'x', flag: 'wx' },
  { op: 'write', path: '/n', data: 'x', flag: 'wx' },
  { op: 'write', path: '/f', data: ' world', flag: 'a' },
  { op: 'write', path: '/n', data: 'appended', flag: 'a' },
  { op: 'write', path: '/l', data: 'via link', flag: 'w' },
  { op: 'write', path: '/broken', data: 'created', flag: 'w' },
  { op: 'write', path: '/broken', data: 'x', flag: 'wx' },
  { op: 'write', path: '/dl/y', data: 'through dir link', flag: 'w' },
  { op: 'write', path: '/n', data: 'x', flag: 'w', mode: 0o600 },
  // mkdir
  { op: 'mkdir', path: '/n', recursive: false },
  { op: 'mkdir', path: '/n', recursive: false, mode: 0o700 },
  { op: 'mkdir', path: '/f', recursive: false },
  { op: 'mkdir', path: '/e', recursive: false },
  { op: 'mkdir', path: '/m/n', recursive: false },
  { op: 'mkdir', path: '/m/n/o', recursive: true },
  { op: 'mkdir', path: '/d', recursive: true },
  { op: 'mkdir', path: '/f', recursive: true },
  { op: 'mkdir', path: '/f/x', recursive: true },
  { op: 'mkdir', path: '/l', recursive: false },
  { op: 'mkdir', path: '/broken', recursive: false },
  { op: 'mkdir', path: '/dl/new', recursive: true },
  // rm
  { op: 'rm', path: '/f', recursive: false, force: false },
  { op: 'rm', path: '/d', recursive: false, force: false },
  { op: 'rm', path: '/d', recursive: true, force: false },
  { op: 'rm', path: '/e', recursive: false, force: false },
  { op: 'rm', path: '/missing', recursive: false, force: false },
  { op: 'rm', path: '/missing', recursive: false, force: true },
  { op: 'rm', path: '/l', recursive: false, force: false },
  { op: 'rm', path: '/dl', recursive: true, force: false },
  { op: 'rm', path: '/broken', recursive: false, force: false },
  // rmdir
  { op: 'rmdir', path: '/e' },
  { op: 'rmdir', path: '/d' },
  { op: 'rmdir', path: '/f' },
  { op: 'rmdir', path: '/missing' },
  { op: 'rmdir', path: '/dl' },
  // rename
  { op: 'rename', from: '/f', to: '/g' },
  { op: 'rename', from: '/f', to: '/d' },
  { op: 'rename', from: '/d', to: '/f' },
  { op: 'rename', from: '/d', to: '/e' },
  { op: 'rename', from: '/e', to: '/d' },
  { op: 'rename', from: '/d', to: '/d/sub' },
  { op: 'rename', from: '/missing', to: '/x' },
  { op: 'rename', from: '/f', to: '/m/x' },
  { op: 'rename', from: '/l', to: '/l2' },
  { op: 'rename', from: '/f', to: '/f' },
  { op: 'rename', from: '/f', to: '/d/x' },
  { op: 'rename', from: '/d/x', to: '/e/x' },
  // symlink
  { op: 'symlink', target: 'f', path: '/s' },
  { op: 'symlink', target: '/abs/target', path: '/s' },
  { op: 'symlink', target: 'f', path: '/f' },
  { op: 'symlink', target: 'f', path: '/m/s' },
  // link
  { op: 'link', existing: '/f', path: '/h' },
  { op: 'link', existing: '/d', path: '/h' },
  { op: 'link', existing: '/missing', path: '/h' },
  { op: 'link', existing: '/f', path: '/d' },
  // chmod
  { op: 'chmod', path: '/f', mode: 0o600 },
  { op: 'chmod', path: '/d', mode: 0o700 },
  { op: 'chmod', path: '/l', mode: 0o640 },
  { op: 'chmod', path: '/missing', mode: 0o600 },
  // utimes
  { op: 'utimes', path: '/f', atimeMs: 1_600_000_000_000, mtimeMs: 1_600_000_001_000 },
  { op: 'utimes', path: '/missing', atimeMs: 1, mtimeMs: 1 },
  // truncate
  { op: 'truncate', path: '/f', len: 2 },
  { op: 'truncate', path: '/f', len: 8 },
  { op: 'truncate', path: '/d', len: 0 },
  { op: 'truncate', path: '/missing', len: 0 },
];

/** @param {string} root @param {Op} op */
function run(root, op) {
  const p = (/** @type {unknown} */ x) => root + String(x);
  switch (op.op) {
    case 'write': {
      /** @type {fs.WriteFileOptions} */
      const opts = { flag: /** @type {string} */ (op.flag) };
      if (op.mode !== undefined) opts.mode = /** @type {number} */ (op.mode);
      fs.writeFileSync(p(op.path), /** @type {string} */ (op.data), opts);
      return undefined;
    }
    case 'mkdir': {
      const r = fs.mkdirSync(p(op.path), { recursive: !!op.recursive, ...(op.mode !== undefined ? { mode: /** @type {number} */ (op.mode) } : {}) });
      return r === undefined ? undefined : r.slice(root.length);
    }
    case 'rm': return fs.rmSync(p(op.path), { recursive: !!op.recursive, force: !!op.force });
    case 'rmdir': return fs.rmdirSync(p(op.path));
    case 'rename': return fs.renameSync(p(op.from), p(op.to));
    case 'symlink': return fs.symlinkSync(/** @type {string} */ (op.target), p(op.path));
    case 'link': return fs.linkSync(p(op.existing), p(op.path));
    case 'chmod': return fs.chmodSync(p(op.path), /** @type {number} */ (op.mode));
    case 'utimes': return fs.utimesSync(p(op.path), /** @type {number} */ (op.atimeMs) / 1000, /** @type {number} */ (op.mtimeMs) / 1000);
    case 'truncate': return fs.truncateSync(p(op.path), /** @type {number} */ (op.len));
    default: throw new Error(`unknown op ${op.op}`);
  }
}

/** Lists the fixture tree as comparable entries. @param {string} root */
function tree(root, dir = '') {
  /** @type {Array<Record<string, unknown>>} */
  const out = [];
  for (const name of fs.readdirSync(root + (dir || '/')).sort()) {
    const rel = `${dir}/${name}`;
    const st = fs.lstatSync(root + rel);
    if (st.isSymbolicLink()) out.push({ path: rel, kind: 'symlink', target: fs.readlinkSync(root + rel) });
    else if (st.isDirectory()) {
      out.push({ path: rel, kind: 'dir', perm: st.mode & 0o7777 });
      out.push(...tree(root, rel));
    } else {
      out.push({ path: rel, kind: 'file', perm: st.mode & 0o7777, nlink: st.nlink, content: fs.readFileSync(root + rel, 'latin1') });
    }
  }
  return out;
}

export function generate() {
  process.umask(0o022);
  const cases = [];
  for (const op of OPS) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'nn-ops-')));
    try {
      for (const e of FIXTURE) {
        if (e.kind === 'dir') fs.mkdirSync(root + e.path);
        else if (e.kind === 'file') fs.writeFileSync(root + e.path, /** @type {string} */ (e.content));
        else fs.symlinkSync(/** @type {string} */ (e.target), root + e.path);
      }
      try {
        const result = run(root, op);
        // Read times before tree() reads the files (reading updates atime).
        const st = op.op === 'utimes' && op.path === '/f' ? fs.statSync(root + '/f') : undefined;
        /** @type {Record<string, unknown>} */
        const ok = { op, tree: tree(root) };
        if (result !== undefined) ok.result = result;
        if (st) ok.times = { atimeMs: st.atimeMs, mtimeMs: st.mtimeMs };
        cases.push(ok);
      } catch (e) {
        const err = /** @type {any} */ (e);
        const strip = (/** @type {unknown} */ s) => (typeof s === 'string' && s.startsWith(root) ? s.slice(root.length) : s);
        cases.push({ op, error: { code: err.code, syscall: err.syscall ?? err.info?.syscall, path: strip(err.path ?? err.info?.path), dest: strip(err.dest) } });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  return { fixture: FIXTURE, umask: 0o022, platform: process.platform, list: cases };
}
