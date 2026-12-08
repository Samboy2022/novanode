// @ts-check
/**
 * Expected `path.posix` results from real Node (15 §3, S1.4 AC3). `resolve` cases use
 * CWD = /home/user/project, which the browser-side port receives through its cwd provider.
 */
import path from 'node:path';

export const CWD = '/home/user/project';

/** @type {string[]} */
const SAMPLES = [
  '', '.', '..', '/', '//', '///', 'a', '/a', 'a/', '/a/', 'a/b', '/a/b/', 'a//b', '/a/./b', '/a/../b', 'a/../..',
  '../a', './a', '/..', '/../a', 'a/b/../../..', '/foo/bar/baz/asdf/quux', '/foo/bar/baz/asdf/quux.html', 'file.txt',
  '.bashrc', '..ext', 'a.b.c', '/a/b.c/', 'dir/.hidden', 'x/y/z.tar.gz', '/a/b/c/.', 'node_modules/@scope/pkg/index.js',
  '/project/src/App.tsx', 'ünï/cødé.ts', 'a\\b', ' /lead', 'trail ', '.../x', 'a/b/..', '/a/b/../',
];

/** @type {string[][]} */
const PAIRS = [
  ['/project', 'src'], ['/a/b', '../c'], ['a', '/b'], ['', ''], ['/', '..'], ['/a/', '/b/'], ['x', 'y', 'z'],
  ['/foo', 'bar', 'baz/asdf', 'quux', '..'], ['/foo/bar', './baz'], ['/foo/bar', '/tmp/file/'], ['wwwroot', 'static_files/png/', '../gif/image.gif'],
  ['.', 'a'], ['a', '.'], ['/a', ''], ['', '/b'],
];

/** @type {Array<[string, string]>} */
const RELATIVE = [
  ['/data/orandea/test/aaa', '/data/orandea/impl/bbb'], ['/a', '/a'], ['/a', '/a/b/c'], ['/a/b/c', '/a'], ['/', '/a'],
  ['/a', '/'], ['/a/b', '/a/bc'], ['/a/bc', '/a/b'], ['a/b', 'a/c'], ['/project', '/project/node_modules/x'],
  ['', ''], ['/foo/../bar', '/bar/baz'], ['/a/b/', '/a/b/c/'],
];

/** @param {string} fn @param {unknown[]} args @param {() => unknown} run */
function record(fn, args, run) {
  try {
    return { fn, args, result: run() };
  } catch (e) {
    return { fn, args, error: /** @type {any} */ (e).code };
  }
}

export function generate() {
  const p = path.posix;
  const cases = [];
  for (const s of SAMPLES) {
    cases.push(record('normalize', [s], () => p.normalize(s)));
    cases.push(record('isAbsolute', [s], () => p.isAbsolute(s)));
    cases.push(record('dirname', [s], () => p.dirname(s)));
    cases.push(record('basename', [s], () => p.basename(s)));
    cases.push(record('extname', [s], () => p.extname(s)));
    cases.push(record('parse', [s], () => p.parse(s)));
    cases.push(record('resolve', [s], () => p.resolve(CWD, s)));
  }
  for (const [s, suffix] of /** @type {Array<[string, string]>} */ ([['/a/b.html', '.html'], ['/a/b.html', 'b.html'], ['b.html', '.html'], ['/a/b', 'b'], ['aaa/bbb', 'bbb'], ['a.js', '.ts'], ['/x/', 'x'], ['file.txt', 'txt']])) {
    cases.push(record('basename', [s, suffix], () => p.basename(s, suffix)));
  }
  for (const args of PAIRS) {
    cases.push(record('join', args, () => p.join(...args)));
    cases.push(record('resolve', args, () => p.resolve(CWD, ...args)));
  }
  cases.push(record('join', [], () => p.join()));
  cases.push(record('resolve', [], () => p.resolve(CWD)));
  for (const [from, to] of RELATIVE) cases.push(record('relative', [from, to], () => p.relative(from, to)));
  for (const obj of [{ root: '/', dir: '/a', base: 'b.c' }, { name: 'x', ext: 'js' }, { name: 'x', ext: '.js' }, { root: '/', base: 'f' }, { dir: 'd', name: 'n', ext: '.e' }, {}]) {
    cases.push(record('format', [obj], () => p.format(obj)));
  }
  for (const bad of [[null], [42], [undefined]]) {
    cases.push(record('normalize', bad, () => p.normalize(/** @type {any} */ (bad[0]))));
    cases.push(record('join', ['a', bad[0]], () => p.join('a', /** @type {any} */ (bad[0]))));
  }
  return { cwd: CWD, sep: p.sep, delimiter: p.delimiter, list: cases };
}
