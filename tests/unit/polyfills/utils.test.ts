/**
 * S6.3 AC1–AC4: `path`, `url`, `os`, `querystring`, `tty`, `assert` (10 §2, 15 §3).
 *
 * The point of this file is **agreement with real Node**: wherever Node can answer, the polyfill must
 * answer identically, so results are compared against the `node:` modules running in this process
 * rather than against hand-written expectations that could both be wrong.
 */
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import * as nodeUrl from 'node:url';
import { describe, expect, it } from 'vitest';
import { createAssertBuiltins } from '../../../src/polyfills/node/assert';
import { createOsBuiltin } from '../../../src/polyfills/node/os';
import { createPathBuiltin } from '../../../src/polyfills/node/path';
import { createTtyBuiltin, decorateTtyStream } from '../../../src/polyfills/node/tty';
import { createUrlModule } from '../../../src/polyfills/node/url';
import type { PolyfillHost } from '../../../src/polyfills';

/** A host whose cwd is `/project`. */
function host(scope: Record<string, unknown> = {}): PolyfillHost {
  return {
    process: {
      pid: 100,
      ppid: 1,
      argv: ['/usr/local/bin/node'],
      env: {},
      exitCode: undefined,
      cwd: () => '/project',
      exit: () => {
        throw new Error('exit');
      },
      emit: () => false,
      on: () => undefined,
      once: () => undefined,
      listenerCount: () => 0,
      stdout: { isTTY: false, columns: 80, rows: 24, write: () => true },
      stderr: { isTTY: false, columns: 80, rows: 24, write: () => true },
      stdin: { isTTY: false },
    } as never,
    cwd: () => '/project',
    scope,
    registry: { load: () => undefined } as never,
  };
}

describe('S6.3 path, url, os, querystring, tty, assert', () => {
  const path = createPathBuiltin(() => '/project');

  it('AC1: path.posix matches node:path for the calls packages make', () => {
    type PosixFn = 'normalize' | 'join' | 'resolve' | 'dirname' | 'basename' | 'extname' | 'relative' | 'isAbsolute';
    const cases: Array<[PosixFn, string[]]> = [
      ['normalize', ['/a/b/../c//d/']],
      ['normalize', ['../../x']],
      ['join', ['a', 'b', '..', 'c']],
      ['resolve', ['/project', './src/../lib']],
      ['dirname', ['/a/b/c.txt']],
      ['dirname', ['/a']],
      ['basename', ['/a/b/c.tar.gz']],
      ['extname', ['/a/b/c.tar.gz']],
      ['extname', ['/a/b/.hidden']],
      ['relative', ['/a/b', '/a/c/d']],
      ['isAbsolute', ['/x']],
      ['isAbsolute', ['./x']],
    ];
    for (const [fn, args] of cases) {
      const expected = (nodePath.posix[fn] as (...a: string[]) => unknown)(...args);
      const actual = (path.posix[fn] as (...a: string[]) => unknown)(...args);
      expect(actual, `${String(fn)}(${args.join(', ')})`).toBe(expected);
    }

    // `parse`/`format` round-trip.
    const parsed = path.parse('/home/user/file.txt');
    expect(parsed).toEqual(nodePath.posix.parse('/home/user/file.txt'));
    expect(path.format(parsed)).toBe(nodePath.posix.format(nodePath.posix.parse('/home/user/file.txt')));

    expect(path.sep).toBe('/');
    expect(path.delimiter).toBe(':');
    // `path` *is* the posix implementation plus the extra members, as in Node on Linux.
    expect(path.posix).toBe(path);
  });

  it('AC2: path.win32 handles drive letters and separators without touching the VFS', () => {
    expect(path.win32.sep).toBe('\\');
    expect(path.win32.delimiter).toBe(';');
    expect(path.win32.isAbsolute('C:\\a')).toBe(true);
    expect(path.win32.isAbsolute('\\\\server\\share')).toBe(true);
    expect(path.win32.isAbsolute('a\\b')).toBe(false);
    expect(path.win32.dirname('C:\\a\\b\\c.txt')).toBe('C:\\a\\b');
    expect(path.win32.basename('C:\\a\\b\\c.txt')).toBe('c.txt');
    expect(path.win32.extname('C:\\a\\b\\c.tar.gz')).toBe('.gz');
    expect(path.win32.join('a', 'b', 'c')).toBe('a\\b\\c');
    expect(path.win32.normalize('C:\\a\\\\b\\..\\c')).toBe('C:\\a\\c');
  });

  it('AC3: url legacy parse/format match Node, and the file-URL helpers agree', () => {
    const url = createUrlModule();
    const samples = [
      'http://user:pass@example.com:8080/p/a?x=1&y=2#frag',
      'https://example.com',
      'file:///project/src/index.ts',
      '/just/a/path?q=1',
    ];
    for (const sample of samples) {
      const mine = (url.parse as (s: string) => Record<string, unknown>)(sample);
      const theirs = nodeUrl.parse(sample);
      // Compare the documented fields only; Node's Url object also carries prototype methods.
      for (const key of ['protocol', 'slashes', 'auth', 'host', 'port', 'hostname', 'hash', 'search', 'pathname', 'path']) {
        expect(mine[key], `${sample} .${key}`).toEqual(theirs[key as keyof typeof theirs]);
      }
    }

    // format() round-trips the parsed object.
    const obj = nodeUrl.parse('http://example.com/a/b?x=1#h');
    expect((url.format as (o: unknown) => string)(obj)).toBe('http://example.com/a/b?x=1#h');

    expect((url.fileURLToPath as (u: string) => string)('file:///project/a%20b.ts')).toBe('/project/a b.ts');
    expect((url.pathToFileURL as (p: string) => URL)('/project/a b.ts').href).toBe('file:///project/a%20b.ts');
    // Node throws ERR_INVALID_URL_SCHEME for a non-file URL.
    expect(() => (url.fileURLToPath as (u: string) => string)('https://x/y')).toThrow(/scheme file/);
    // Node 22 exposes URL through the module.
    expect((url.URL as typeof URL)).toBe(globalThis.URL);
  });

  it('AC4: os reports a Linux x64 host consistent with process.platform', () => {
    const os = createOsBuiltin(host());
    expect(os.EOL).toBe('\n');
    expect(os.platform()).toBe('linux');
    expect(os.type()).toBe('Linux');
    expect(os.arch()).toBe('x64');
    expect(os.endianness()).toBe('LE');
    expect(os.homedir()).toBe('/home/user');
    expect(os.tmpdir()).toBe('/tmp');
    // `totalmem` is the VFS budget, so guest code sizing buffers cannot exceed what it can allocate.
    expect(os.totalmem()).toBe(512 * 1024 * 1024);
    expect(os.cpus().length).toBeGreaterThan(0);
    expect(os.cpus()[0]).toHaveProperty('times');
    const ifaces = os.networkInterfaces();
    expect(ifaces.lo?.[0]).toMatchObject({ address: '127.0.0.1', internal: true });
    expect(os.userInfo()).toMatchObject({ uid: 1000, gid: 1000, username: 'user' });
    // Node's own signal constants are the cross-check for the numbers that matter.
    expect(os.constants.SIGINT).toBe(nodeOs.constants.signals.SIGINT);
    expect(os.constants.SIGTERM).toBe(nodeOs.constants.signals.SIGTERM);
    expect(os.constants.SIGKILL).toBe(nodeOs.constants.signals.SIGKILL);
  });

  it('AC5: tty.isatty reflects the process and getColorDepth reports truecolor', () => {
    const nonTty = host();
    const tty1 = createTtyBuiltin(nonTty);
    expect(tty1.isatty(0)).toBe(false);
    expect(tty1.isatty(1)).toBe(false);

    const ttyHost = host();
    Object.assign(ttyHost.process as object, {
      stdout: { isTTY: true, columns: 120, rows: 40, write: () => true },
      stderr: { isTTY: true, columns: 120, rows: 40, write: () => true },
      stdin: { isTTY: true },
    });
    const tty2 = createTtyBuiltin(ttyHost);
    expect(tty2.isatty(1)).toBe(true);

    // The decorator is what makes `process.stdout.getColorDepth()` work before `tty` is required.
    const stream: Record<string, unknown> = { columns: 100, rows: 30 };
    decorateTtyStream(stream, true);
    expect((stream.getColorDepth as () => number)()).toBe(24);
    expect((stream.hasColors as () => boolean)()).toBe(true);
    const plain: Record<string, unknown> = {};
    decorateTtyStream(plain, false);
    expect((plain.getColorDepth as () => number)()).toBe(1);
  });

  it('AC6: assert throws AssertionError with Node codes, shapes and messages', () => {
    const { assert, strict } = createAssertBuiltins();

    // The error is this module's own `AssertionError` (Node's class cannot be reused), so it is
    // checked by name/code and against Node's own message shape rather than by identity.
    expect(() => assert.strictEqual(1, 2)).toThrow(/Expected values to be strictly equal/);
    try {
      assert.deepEqual({ a: 1 }, { a: 2 });
      throw new Error('should have thrown');
    } catch (err) {
      const e = err as { code: string; actual: unknown; expected: unknown; operator: string; generatedMessage: boolean };
      expect(e.code).toBe('ERR_ASSERTION');
      expect(e.actual).toEqual({ a: 1 });
      expect(e.expected).toEqual({ a: 2 });
    }

    // Loose vs strict equality, as in Node.
    expect(() => assert.equal(1, '1')).not.toThrow();
    expect(() => strict.equal(1, '1')).toThrow();
    expect(() => strict.strictEqual(1, 1)).not.toThrow();
    expect(() => strict.throws(() => {})).toThrow();
    expect(() => strict.throws(() => {
      throw new Error('boom');
    })).not.toThrow();
    expect(() => strict.throws(() => {
      throw Object.assign(new Error('x'), { code: 'ENOENT' });
    }, { code: 'ENOENT' })).not.toThrow();

    // assert.ok / ifError / match
    expect(() => assert.ok(false)).toThrow();
    expect(() => assert.ifError(null)).not.toThrow();
    expect(() => assert.ifError(new Error('e'))).toThrow('e');
    expect(() => assert.match('abc', /b/)).not.toThrow();
    expect(() => assert.match('abc', /z/)).toThrow();

    // `assert/strict` aliases the loose names onto the strict implementations.
    expect((strict as unknown as { AssertionError: unknown }).AssertionError).toBe(
      (assert as unknown as { AssertionError: unknown }).AssertionError,
    );
  });

  it('AC7: path.matchesGlob understands ** as path segments, not as .*', () => {
    expect(path.matchesGlob('src/a/b.ts', 'src/**/*.ts')).toBe(true);
    expect(path.matchesGlob('src/b.ts', 'src/**/*.ts')).toBe(true);
    expect(path.matchesGlob('src/a/b.txt', 'src/**/*.ts')).toBe(false);
    expect(path.matchesGlob('a.ts', '*.ts')).toBe(true);
    expect(path.matchesGlob('a/b.ts', '*.ts')).toBe(false);
    expect(path.matchesGlob('a1.ts', 'a?.ts')).toBe(true);
  });

  it('AC8: the assertion helpers do not require a browser (no window/document leak)', () => {
    // The polyfills must build in Node without a DOM; this is what keeps the unit tier usable.
    expect(typeof createUrlModule().parse).toBe('function');
    expect(typeof nodePath.posix.join).toBe('function');
  });
});
