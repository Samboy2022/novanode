import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ERROR_CATALOGUE,
  NovaError,
  SYSTEM_ERRORS,
  errorFromJSON,
  errorToJSON,
  novaError,
  systemError,
  type NovaErrorCode,
  type NovaErrorJSON,
  type SystemErrorCode,
} from '../../../src/shared/errors';

/** Runs `fn` in real Node and returns the thrown error. */
function nodeError(fn: () => unknown): NodeJS.ErrnoException {
  try {
    fn();
  } catch (e) {
    return e as NodeJS.ErrnoException;
  }
  throw new Error('expected a throw');
}

const nodeRequire = createRequire(import.meta.url);

const shape = (e: object) => {
  const x = e as Record<string, unknown>;
  return { name: x.name, message: x.message, code: x.code, syscall: x.syscall, path: x.path, dest: x.dest, keys: Object.keys(e) };
};

describe('S1.4 NovaError serialisation (AC1)', () => {
  const full: NovaErrorJSON = {
    code: 'ERR_EGRESS_CORS',
    message: 'Request to https://x.test was blocked by CORS',
    hint: 'The server must allow CORS, or configure an egress proxy.',
    pid: 104,
    path: '/project/a.js',
    syscall: 'fetch',
    details: { url: 'https://x.test', nested: { n: 1, list: [1, 'a', null] } },
    docs: 'https://docs.novanode.dev/errors/ERR_EGRESS_CORS',
  };

  it('round-trips every field without loss', () => {
    const e = NovaError.fromJSON(full);
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('NovaError');
    expect(e.toJSON()).toEqual(full);
    expect(NovaError.fromJSON(JSON.parse(JSON.stringify(e))).toJSON()).toEqual(full);
    expect(NovaError.fromJSON(structuredClone(e.toJSON())).toJSON()).toEqual(full);
  });

  it('omits absent optional fields', () => {
    const e = new NovaError({ code: 'ERR_X', message: 'm' });
    expect(e.toJSON()).toStrictEqual({ code: 'ERR_X', message: 'm' });
  });

  it('NovaError.from keeps Node codes and wraps unknowns as ERR_INTERNAL', () => {
    const fsErr = NovaError.from(systemError('ENOENT', 'open', '/x'));
    expect(fsErr.toJSON()).toMatchObject({ code: 'ENOENT', syscall: 'open', path: '/x' });
    expect(fsErr.cause).toBeInstanceOf(Error);
    expect(NovaError.from('boom').code).toBe('ERR_INTERNAL');
  });
});

describe('S1.4 error catalogue (03 §1.3, P1.T4.2–P1.T4.3)', () => {
  const required: NovaErrorCode[] = [
    'ERR_RUNTIME_EXISTS', 'ERR_NOT_ISOLATED', 'ERR_FEATURE_UNAVAILABLE_DEGRADED', 'ERR_SYNC_UNAVAILABLE',
    'ERR_UNKNOWN_BUILTIN_MODULE', 'ERR_NOT_SUPPORTED_IN_BROWSER', 'ERR_NATIVE_ADDON', 'ERR_EGRESS_CORS',
    'ERR_REGISTRY_UNREACHABLE', 'ERR_INTEGRITY', 'ERR_PEER_CONFLICT', 'ERR_MEMORY_BUDGET', 'ERR_PROCESS_LIMIT',
    'ERR_WORKER_CRASHED', 'ERR_ARTIFACT_MISMATCH', 'ERR_EGRESS_BLOCKED', 'ERR_PACKAGE_NOT_FOUND',
    'ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_REQUIRE_ASYNC_MODULE', 'ERR_TAR_PATH', 'ERR_INVALID_ARG_VALUE', 'ERR_NOT_SUPPORTED',
  ];

  it('contains every code named in the specs', () => {
    for (const code of required) expect(ERROR_CATALOGUE, code).toHaveProperty(code);
  });

  it('uses the hints from 03 §1.3 verbatim', () => {
    const hints: Partial<Record<NovaErrorCode, string>> = {
      ERR_RUNTIME_EXISTS: 'Dispose the existing runtime or pass a new instanceId.',
      ERR_NOT_ISOLATED: 'Serve the page with COOP/COEP headers (see setup guide).',
      ERR_FEATURE_UNAVAILABLE_DEGRADED: 'Open in Chrome, Edge or Firefox for full mode.',
      ERR_SYNC_UNAVAILABLE: 'Use the async child_process API.',
      ERR_NOT_SUPPORTED_IN_BROWSER: 'Use fetch() or an HTTP API instead.',
      ERR_EGRESS_CORS: 'The server must allow CORS, or configure an egress proxy.',
      ERR_REGISTRY_UNREACHABLE: 'Check the package name and your connection.',
      ERR_INTEGRITY: 'The download was corrupted; retry.',
      ERR_PEER_CONFLICT: 'Install matching versions or use --force.',
      ERR_MEMORY_BUDGET: 'Delete files or raise memoryBudgetMb.',
      ERR_PROCESS_LIMIT: 'Stop unused processes.',
      ERR_WORKER_CRASHED: 'See runtime.diagnostics() for the crash report.',
    };
    for (const [code, hint] of Object.entries(hints)) expect(novaError(code as NovaErrorCode).hint, code).toBe(hint);
    expect(novaError('ERR_NATIVE_ADDON', { package: 'sharp', alternative: '@jsquash/webp' }).hint).toBe(
      'This package needs a native binary. Try @jsquash/webp.',
    );
  });

  it('builds messages with params, a docs link and no trailing period', () => {
    const e = novaError('ERR_SYNC_UNAVAILABLE', { api: 'execSync' }, { pid: 101 });
    expect(e.message).toBe('execSync needs shared memory, which is unavailable in degraded mode');
    expect(e.docs).toBe('https://docs.novanode.dev/errors/ERR_SYNC_UNAVAILABLE');
    expect(e.pid).toBe(101);
    for (const code of Object.keys(ERROR_CATALOGUE) as NovaErrorCode[]) {
      if (code === 'ERR_REQUIRE_ASYNC_MODULE') continue; // Node's own wording ends with a period
      expect(novaError(code).message, code).not.toMatch(/\.$/);
    }
  });

  it('matches Node wording for Node-defined codes', () => {
    const real = nodeError(() => nodeRequire('node:nope'));
    expect(novaError('ERR_UNKNOWN_BUILTIN_MODULE', { name: 'node:nope' }).message).toBe(real.message);
    expect(novaError('ERR_PACKAGE_PATH_NOT_EXPORTED', { subpath: './x', packageJson: '/n/p/package.json' }).message).toBe(
      'Package subpath \'./x\' is not defined by "exports" in /n/p/package.json',
    );
  });
});

describe('S1.4 Node system error factories (AC2)', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'nn-errors-'));
    fs.mkdirSync(join(dir, 'full'));
    writeFileSync(join(dir, 'full', 'f'), 'x');
    writeFileSync(join(dir, 'file'), 'x');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const cases: Array<[string, () => unknown, SystemErrorCode, string, (d: string) => [string?, string?]]> = [
    ['ENOENT open', () => fs.openSync(join(dir, 'missing'), 'r'), 'ENOENT', 'open', (d) => [join(d, 'missing')]],
    ['EEXIST mkdir', () => fs.mkdirSync(join(dir, 'full')), 'EEXIST', 'mkdir', (d) => [join(d, 'full')]],
    ['ENOTDIR scandir', () => fs.readdirSync(join(dir, 'file')), 'ENOTDIR', 'scandir', (d) => [join(d, 'file')]],
    ['ENOTEMPTY rmdir', () => fs.rmdirSync(join(dir, 'full')), 'ENOTEMPTY', 'rmdir', (d) => [join(d, 'full')]],
    ['EISDIR read (no path)', () => fs.readFileSync(dir), 'EISDIR', 'read', () => []],
    ['ENOENT rename (dest)', () => fs.renameSync(join(dir, 'a'), join(dir, 'b')), 'ENOENT', 'rename', (d) => [join(d, 'a'), join(d, 'b')]],
  ];

  for (const [label, fn, code, syscall, paths] of cases) {
    it(`${label} matches real Node (message, code, syscall, path, dest, key order)`, () => {
      const real = nodeError(fn);
      const [p, dest] = paths(dir);
      const ours = systemError(code, syscall, p, dest);
      expect(shape(ours)).toEqual(shape(real));
      expect(ours).toBeInstanceOf(Error);
      expect(ours.errno).toBe(SYSTEM_ERRORS[code].errno);
    });
  }

  it('uses libuv descriptions identical to real Node for every supported code', () => {
    const byName = new Map<string, string>();
    for (const [name, description] of getSystemErrorMap().values()) byName.set(name, description);
    for (const [code, info] of Object.entries(SYSTEM_ERRORS)) {
      if (code === 'ENOTFOUND') continue;
      expect(info.description, code).toBe(byName.get(code));
    }
  });

  it('uses Linux errno numbers (process.platform is linux, FR-6.7)', () => {
    expect(systemError('ENOENT', 'open').errno).toBe(-2);
    expect(systemError('ENOTEMPTY', 'rmdir').errno).toBe(-39);
    expect(systemError('ELOOP', 'stat').errno).toBe(-40);
    expect(systemError('EADDRINUSE', 'listen').errno).toBe(-98);
  });

  it('ENOTFOUND mirrors getaddrinfo errors', () => {
    const e = systemError('ENOTFOUND', 'getaddrinfo', 'db.example.com');
    expect(e.message).toBe('getaddrinfo ENOTFOUND db.example.com');
    expect(e.hostname).toBe('db.example.com');
    expect(e.errno).toBe(-3008);
  });

  it('crosses the worker boundary as JSON and comes back Node-shaped', () => {
    const original = systemError('ENOENT', 'rename', '/a', '/b');
    const back = errorFromJSON(structuredClone(errorToJSON(original)));
    expect(shape(back)).toEqual(shape(original));
    const nova = novaError('ERR_PROCESS_LIMIT', { max: 32 });
    expect((errorFromJSON(errorToJSON(nova)) as NovaError).toJSON()).toEqual(nova.toJSON());
  });
});
