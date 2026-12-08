import * as fs from 'node:fs';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MemoryVolume } from '../../../src/vfs/memory-volume';
import { S_IFCHR, S_IFDIR, S_IFMT, S_IFREG, createDir, createFile, createSymlink, type DirNode, type VFSNode } from '../../../src/vfs/nodes';
import { codeOf, makeVolume } from './helpers';

/** Inserts nodes directly (S2.1 has no `apply` yet; S2.2 tests the ops). */
function seed(vol: MemoryVolume, spec: Record<string, { dir: true } | { file: string } | { link: string }>): void {
  const root = (vol as unknown as { root: DirNode }).root;
  let ino = 1000;
  for (const [path, what] of Object.entries(spec)) {
    const parts = path.split('/').filter(Boolean);
    let dir = root;
    for (const p of parts.slice(0, -1)) dir = dir.children.get(p) as DirNode;
    const name = parts.at(-1)!;
    let node: VFSNode;
    if ('dir' in what) node = createDir(ino++, 0o755, 1);
    else if ('file' in what) node = createFile(ino++, 0o644, 1, new TextEncoder().encode(what.file));
    else node = createSymlink(ino++, what.link, 1);
    dir.children.set(name, node);
  }
}

const TREE = {
  '/a': { dir: true },
  '/a/link': { link: '/x/y' },
  '/a/rel': { link: '../x/y' },
  '/x': { dir: true },
  '/x/y': { dir: true },
  '/x/y/deep.txt': { file: 'deep' },
  '/x/z': { file: 'z' },
  '/file.txt': { file: 'hello' },
  '/loop1': { link: '/loop2' },
  '/loop2': { link: '/loop1' },
  '/self': { link: 'self' },
  '/flink': { link: 'file.txt' },
  '/dangling': { link: '/nope' },
  '/empty': { link: '' },
} as const;

describe('S2.1 lookup and symlinks', () => {
  const { vol } = makeVolume();
  seed(vol, TREE as never);

  it('AC1: /a/link/../z resolves to /x/z (.. after symlink expansion)', () => {
    expect(vol.realpath('/a/link/../z')).toBe('/x/z');
    expect(new TextDecoder().decode(vol.readFile('/a/link/../z'))).toBe('z');
    expect(vol.realpath('/a/rel/deep.txt')).toBe('/x/y/deep.txt');
    expect(vol.realpath('/a/link')).toBe('/x/y');
  });

  it('AC2: a symlink cycle throws ELOOP after 40 hops', () => {
    expect(codeOf(() => vol.stat('/loop1'))).toBe('ELOOP');
    expect(codeOf(() => vol.stat('/self'))).toBe('ELOOP');
    expect(codeOf(() => vol.stat('/loop1', { follow: false }))).toBe('ok');
    // A chain h0 → h1 → … → h40 → file: from h1 it is 40 hops (allowed), from h0 it is 41.
    seed(vol, Object.fromEntries(Array.from({ length: 42 }, (_, i) => [`/h${i}`, i === 41 ? { file: 'end' } : { link: `/h${i + 1}` }])) as never);
    expect(codeOf(() => vol.stat('/h1'))).toBe('ok');
    expect(codeOf(() => vol.stat('/h0'))).toBe('ELOOP');
  });

  it('AC3: /file.txt/child throws ENOTDIR (also with a trailing slash)', () => {
    expect(codeOf(() => vol.stat('/file.txt/child'))).toBe('ENOTDIR');
    expect(codeOf(() => vol.stat('/file.txt/'))).toBe('ENOTDIR');
    expect(codeOf(() => vol.readdir('/file.txt'))).toBe('ENOTDIR');
    expect(codeOf(() => vol.stat('/flink/x'))).toBe('ENOTDIR');
  });

  it('AC4: ENAMETOOLONG over 4,096 bytes or 255-byte segments; NUL is ERR_INVALID_ARG_VALUE', () => {
    expect(codeOf(() => vol.stat('/' + 'a'.repeat(255)))).toBe('ENOENT');
    expect(codeOf(() => vol.stat('/' + 'a'.repeat(256)))).toBe('ENAMETOOLONG');
    expect(codeOf(() => vol.stat('/' + 'é'.repeat(128)))).toBe('ENAMETOOLONG'); // 256 bytes UTF-8
    const long = '/' + Array.from({ length: 30 }, () => 'b'.repeat(200)).join('/');
    expect(long.length).toBeGreaterThan(4097);
    expect(codeOf(() => vol.stat(long.slice(0, 4096)))).toBe('ENOENT');
    expect(codeOf(() => vol.stat(long.slice(0, 4097)))).toBe('ENAMETOOLONG');
    let err: unknown;
    try {
      vol.stat('/a\0b');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TypeError);
    expect(err).toMatchObject({
      code: 'ERR_INVALID_ARG_VALUE',
      message: "The argument 'path' must be a string, Uint8Array, or URL without null bytes. Received '/a\\x00b'",
    });
  });

  it('dangling and empty symlinks: stat ENOENT, lstat/readlink ok', () => {
    expect(codeOf(() => vol.stat('/dangling'))).toBe('ENOENT');
    expect(vol.readlink('/dangling')).toBe('/nope');
    expect(codeOf(() => vol.stat('/empty'))).toBe('ENOENT');
    expect(codeOf(() => vol.readlink('/file.txt'))).toBe('EINVAL');
    expect(vol.exists('/dangling')).toBe(false);
    expect(vol.exists('/flink')).toBe(true);
  });

  it('errors are Node-shaped with the caller path and syscall', () => {
    expect(() => vol.stat('/nope/x')).toThrow("ENOENT: no such file or directory, stat '/nope/x'");
    expect(() => vol.stat('/nope', { follow: false })).toThrow("ENOENT: no such file or directory, lstat '/nope'");
    expect(() => vol.readFile('/x')).toThrow('EISDIR: illegal operation on a directory, read');
    expect(() => vol.readdir('/missing')).toThrow("ENOENT: no such file or directory, scandir '/missing'");
  });

  it('relative paths resolve against /project; . and .. at the root stay at /', () => {
    expect(vol.realpath('.')).toBe('/project');
    expect(vol.realpath('..')).toBe('/');
    expect(vol.realpath('/../../x/./y/')).toBe('/x/y');
    expect(vol.realpath('/')).toBe('/');
  });
});

describe('S2.1 initial tree (AC5, 07 §2.3)', () => {
  const { vol } = makeVolume();
  const perm = (p: string) => vol.stat(p).mode & 0o7777;
  const type = (p: string) => vol.stat(p, { follow: false }).mode & S_IFMT;

  it('has the standard directories with the right modes', () => {
    expect(vol.readdir('/')).toEqual(['dev', 'home', 'proc', 'project', 'tmp', 'usr']);
    for (const [p, m] of [['/', 0o755], ['/project', 0o755], ['/tmp', 0o1777], ['/home/user', 0o755], ['/usr/local/bin', 0o755]] as const) {
      expect(type(p), p).toBe(S_IFDIR);
      expect(perm(p), p).toBe(m);
    }
    expect(vol.stat('/proc/self').kind).toBe('dir');
  });

  it('has executable shims for node, npm, npx, sh', () => {
    expect(vol.readdir('/usr/local/bin')).toEqual(['node', 'npm', 'npx', 'sh']);
    for (const s of ['node', 'npm', 'npx', 'sh']) {
      expect(type(`/usr/local/bin/${s}`)).toBe(S_IFREG);
      expect(perm(`/usr/local/bin/${s}`)).toBe(0o755);
    }
  });

  it('has character devices in /dev', () => {
    expect(vol.readdir('/dev')).toEqual(['null', 'stderr', 'stdin', 'stdout', 'urandom']);
    expect(type('/dev/null')).toBe(S_IFCHR);
    expect(vol.stat('/dev/null').kind).toBe('chardev');
    expect(vol.readdir('/dev', true)[0]).toEqual({ name: 'null', kind: 'chardev', parentPath: '/dev' });
  });

  it('counts usage and gives unique inodes starting at 2', () => {
    const u = vol.usage();
    expect(u.dirs).toBe(11); // /, project, tmp, home, user, usr, local, bin, dev, proc, self
    expect(u.files).toBe(9);
    expect(u.symlinks).toBe(0);
    expect(vol.stat('/').ino).toBe(2);
    const inos = ['/', '/project', '/tmp', '/dev/null', '/usr/local/bin/node'].map((p) => vol.stat(p).ino);
    expect(new Set(inos).size).toBe(inos.length);
    expect(vol.stat('/').nlink).toBe(2 + 6);
  });
});

describe('S2.1 lookup matches the real filesystem', () => {
  let base = '';
  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'nn-lookup-')));
    for (const [p, what] of Object.entries(TREE)) {
      const full = join(base, p);
      // Plain concatenation: path.join would normalise `..` lexically, which is what we must not do.
      if ('dir' in what) fs.mkdirSync(full);
      else if ('file' in what) fs.writeFileSync(full, what.file);
      else if (what.link !== '') fs.symlinkSync(what.link.startsWith('/') ? join(base, what.link) : what.link, full);
    }
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  const { vol } = makeVolume();
  seed(vol, TREE as never);
  const cases = [
    '/a/link/../z', '/a/rel/deep.txt', '/a/link', '/a/link/', '/a/rel/..', '/file.txt', '/file.txt/', '/file.txt/x',
    '/flink', '/flink/', '/dangling', '/loop1', '/self', '/x/y/../z', '/x/../x/y/./deep.txt', '/nope', '/nope/x', '/a/nope/..',
  ];
  // macOS resolves `file/` successfully; Linux (which NovaNode emulates) says ENOTDIR. Linux CI checks these.
  const darwinDiffers = new Set(['/file.txt/', '/flink/']);
  for (const p of cases) {
    it.skipIf(process.platform === 'darwin' && darwinDiffers.has(p))(`realpath/lstat ${p}`, () => {
      const real = (fn: () => string) => {
        try {
          return fn();
        } catch (e) {
          return (e as { code: string }).code;
        }
      };
      const strip = (s: string) => (s.startsWith(base) ? s.slice(base.length) || '/' : s);
      expect(real(() => vol.realpath(p))).toBe(real(() => strip(fs.realpathSync.native(base + p))));
      const kind = (s: fs.Stats) => (s.isDirectory() ? 'dir' : s.isSymbolicLink() ? 'symlink' : 'file');
      expect(real(() => vol.stat(p, { follow: false }).kind)).toBe(real(() => kind(fs.lstatSync(base + p))));
    });
  }
});
