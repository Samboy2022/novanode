import { describe, expect, it } from 'vitest';
import { ModuleResolver, nodeModulePaths } from '../../../src/engine/resolver';
import { Logger } from '../../../src/shared/logger';
import { posix } from '../../../src/shared/path';
import { SharedVFSController } from '../../../src/threading/shared-vfs';
import { SharedVFSReader } from '../../../src/threading/shared-vfs-reader';
import { WorkerVFS } from '../../../src/threading/worker-vfs';
import { MemoryVolume } from '../../../src/vfs/memory-volume';
import reference from '../../fixtures/node-reference/resolution.json';
import { RESOLUTION_FILES } from '../../fixtures/resolution/fixture-spec.mjs';

const enc = (s: string) => new TextEncoder().encode(s);

interface RefCase {
  label: string;
  specifier: string;
  parent: string;
  mode: 'require' | 'import';
  ok: boolean;
  id?: string;
  errorCode?: string;
}

function mountResolutionFixtures(): { volume: MemoryVolume; logger: Logger } {
  const logger = Logger.create({ level: 'debug' });
  const volume = new MemoryVolume({ budgetBytes: 32 * 1024 * 1024, logger });
  for (const item of RESOLUTION_FILES) {
    const full = `/project${item.path}`;
    volume.apply({ op: 'mkdir', path: posix.dirname(full), recursive: true });
    if (item.symlink !== undefined) {
      volume.apply({ op: 'symlink', target: item.symlink, path: full });
    } else {
      volume.apply({ op: 'write', path: full, data: enc(item.content ?? '') });
    }
  }
  return { volume, logger };
}

describe('S5.1 ModuleResolver (Node algorithm + exports/imports)', () => {
  it('AC1: matches real Node 22 across every 09 §3.2 reference fixture case (MemoryVolume & WorkerVFS)', () => {
    const { volume, logger } = mountResolutionFixtures();
    const vfsCtrl = new SharedVFSController({ volume, logger, sizeMb: 64 });
    // Mirror all fixture files into SharedVFS (including node_modules promotions) so WorkerVFS reads synchronously.
    for (const item of RESOLUTION_FILES) {
      const full = `/project${item.path}`;
      if (item.symlink === undefined && full.includes('/node_modules/')) vfsCtrl.promote(full);
    }
    const workerVfs = new WorkerVFS({ reader: new SharedVFSReader(vfsCtrl.sab) });

    const volResolver = new ModuleResolver({ fs: volume, logger });
    const workerResolver = new ModuleResolver({ fs: workerVfs, logger });

    for (const c of reference.cases as RefCase[]) {
      const parentPath = `/project${c.parent}`;
      for (const resolver of [volResolver, workerResolver]) {
        if (c.ok) {
          const res = resolver.resolve(c.specifier, parentPath, c.mode);
          expect(res.id, `${c.label} (${c.mode})`).toBe(c.id);
        } else {
          let thrownCode = '';
          try {
            resolver.resolve(c.specifier, parentPath, c.mode);
          } catch (e) {
            thrownCode = (e as { code?: string }).code ?? 'NO_CODE';
          }
          expect(thrownCode, `${c.label} (${c.mode})`).toBe(c.errorCode);
        }
      }
    }
  });

  it('AC1 extras: normalises Windows backslashes in package.json, probes TS/JSX extensions, file:// URLs, custom conditions & --preserve-symlinks', () => {
    const { volume, logger } = mountResolutionFixtures();
    volume.apply({ op: 'mkdir', path: '/project/node_modules/win-pkg/dist', recursive: true });
    volume.apply({
      op: 'write',
      path: '/project/node_modules/win-pkg/package.json',
      data: enc(JSON.stringify({ name: 'win-pkg', main: 'dist\\entry.js' })),
    });
    volume.apply({ op: 'write', path: '/project/node_modules/win-pkg/dist/entry.js', data: enc('module.exports = 1;') });

    volume.apply({ op: 'write', path: '/project/src/comp.tsx', data: enc('export const C = () => null;') });
    volume.apply({ op: 'write', path: '/project/src/addon.node', data: new Uint8Array([0]) });

    volume.apply({ op: 'mkdir', path: '/project/node_modules/dev-cond', recursive: true });
    volume.apply({
      op: 'write',
      path: '/project/node_modules/dev-cond/package.json',
      data: enc(JSON.stringify({ name: 'dev-cond', exports: { development: './dev.mjs', default: './prod.mjs' } })),
    });
    volume.apply({ op: 'write', path: '/project/node_modules/dev-cond/dev.mjs', data: enc('export default 1;') });
    volume.apply({ op: 'write', path: '/project/node_modules/dev-cond/prod.mjs', data: enc('export default 2;') });

    const resolver = new ModuleResolver({ fs: volume, logger, conditions: ['development'] });
    expect(resolver.resolve('win-pkg', '/project/src/caller.cjs', 'require')).toEqual({
      id: '/project/node_modules/win-pkg/dist/entry.js',
      format: 'cjs',
    });
    expect(resolver.resolve('./comp', '/project/src/index.mjs', 'import')).toEqual({
      id: '/project/src/comp.tsx',
      format: 'esm',
    });
    expect(resolver.resolve('./addon', '/project/src/caller.cjs', 'require')).toEqual({
      id: '/project/src/addon.node',
      format: 'addon',
    });
    expect(resolver.resolve('file:///project/src/data.json', '/project/src/index.mjs', 'import')).toEqual({
      id: '/project/src/data.json',
      format: 'json',
    });
    expect(resolver.resolve('dev-cond', '/project/src/index.mjs', 'import').id).toBe(
      '/project/node_modules/dev-cond/dev.mjs',
    );

    const preserve = new ModuleResolver({ fs: volume, logger, preserveSymlinks: true });
    expect(preserve.resolve('linked-pkg', '/project/src/caller.cjs', 'require').id).toBe(
      '/project/node_modules/linked-pkg/real.js',
    );

    expect(nodeModulePaths('/project/src/cjs-dir')).toEqual([
      '/project/src/cjs-dir/node_modules',
      '/project/src/node_modules',
      '/project/node_modules',
      '/node_modules',
    ]);
  });

  it('AC2: throws ERR_PACKAGE_PATH_NOT_EXPORTED for unexported subpaths and ERR_UNKNOWN_BUILTIN_MODULE for unknown node:*', () => {
    const { volume, logger } = mountResolutionFixtures();
    const resolver = new ModuleResolver({ fs: volume, logger });

    expect(() => resolver.resolve('sugar-pkg/lib/secret.js', '/project/src/index.mjs', 'import')).toThrow(
      expect.objectContaining({
        code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
        message: `Package subpath './lib/secret.js' is not defined by "exports" in /project/node_modules/sugar-pkg/package.json`,
      }),
    );

    expect(() => resolver.resolve('node:does_not_exist', '/project/src/index.mjs', 'import')).toThrow(
      expect.objectContaining({
        code: 'ERR_UNKNOWN_BUILTIN_MODULE',
        message: 'No such built-in module: node:does_not_exist',
      }),
    );
  });

  it('AC3: drops resolutionCache and pkgJsonCache entries for /project/src on vfs-sync and resolves cached < 5 µs', () => {
    const { volume, logger } = mountResolutionFixtures();
    const resolver = new ModuleResolver({ fs: volume, logger });

    // Prime resolution under /project/src -> `./target` resolves to target.js initially, then replaced with target.ts.
    volume.apply({ op: 'write', path: '/project/src/dyn.ts', data: enc('export const v = 1;') });
    expect(resolver.resolve('./dyn', '/project/src/index.mjs', 'import').id).toBe('/project/src/dyn.ts');
    expect(resolver.cacheSize).toBeGreaterThan(0);

    // Replace dyn.ts with dyn.js without invalidating -> still hits cache.
    volume.apply({ op: 'rm', path: '/project/src/dyn.ts', recursive: false, force: true });
    volume.apply({ op: 'write', path: '/project/src/dyn.js', data: enc('export const v = 2;') });
    expect(resolver.resolve('./dyn', '/project/src/index.mjs', 'import').id).toBe('/project/src/dyn.ts');

    // Invalidate `/project/src` (as `vfs-sync` / `vfs-invalidate` does) -> re-resolves to `/project/src/dyn.js`.
    resolver.invalidate(['/project/src/dyn.ts', '/project/src/dyn.js']);
    expect(resolver.resolve('./dyn', '/project/src/index.mjs', 'import').id).toBe('/project/src/dyn.js');

    // 09 §8 spot-check: cached resolve < 5 µs (measured ~0.3 µs uninstrumented). The CI bound is
    // generous (BUILD-PLAN §0 timing rule): coverage instrumentation and parallel suites slow it.
    // Best of three batches: a single batch can be dominated by one GC pause, which made this flake
    // when the full suite ran (BUILD-PLAN §0.5 keeps CI bounds generous; nightly owns the target).
    const ITERS = 20_000;
    let bestUs = Infinity;
    for (let batch = 0; batch < 3; batch++) {
      const t0 = performance.now();
      for (let i = 0; i < ITERS; i++) {
        resolver.resolve('cond-pkg', '/project/src/index.mjs', 'import');
      }
      bestUs = Math.min(bestUs, ((performance.now() - t0) * 1000) / ITERS);
    }
    expect(bestUs).toBeLessThan(25);
  });

  it('AC4: polyfilled packages resolve to polyfills ONLY when the real package exists in node_modules', () => {
    const { volume, logger } = mountResolutionFixtures();
    const resolver = new ModuleResolver({ fs: volume, logger });

    // Not installed in node_modules -> MODULE_NOT_FOUND (never leaks a phantom package).
    expect(() => resolver.resolve('esbuild', '/project/src/caller.cjs', 'require')).toThrow(
      expect.objectContaining({ code: 'MODULE_NOT_FOUND' }),
    );
    expect(() => resolver.resolve('rollup/parseAst', '/project/src/index.mjs', 'import')).toThrow(
      expect.objectContaining({ code: 'ERR_MODULE_NOT_FOUND' }),
    );

    // Install real `esbuild` and `rollup` package directories in `node_modules`.
    volume.apply({ op: 'mkdir', path: '/project/node_modules/esbuild', recursive: true });
    volume.apply({
      op: 'write',
      path: '/project/node_modules/esbuild/package.json',
      data: enc(JSON.stringify({ name: 'esbuild', version: '0.28.2', main: 'lib/main.js' })),
    });
    volume.apply({ op: 'mkdir', path: '/project/node_modules/rollup', recursive: true });
    volume.apply({
      op: 'write',
      path: '/project/node_modules/rollup/package.json',
      data: enc(JSON.stringify({ name: 'rollup', version: '4.70.1', main: 'dist/rollup.js' })),
    });

    resolver.invalidate('/project/node_modules');

    expect(resolver.resolve('esbuild', '/project/src/caller.cjs', 'require')).toEqual({
      id: 'polyfill:esbuild',
      format: 'builtin',
      polyfill: {
        name: 'esbuild',
        packageDir: '/project/node_modules/esbuild',
        version: '0.28.2',
      },
    });
    expect(resolver.resolve('rollup/parseAst', '/project/src/index.mjs', 'import')).toEqual({
      id: 'polyfill:rollup/parseAst',
      format: 'builtin',
      polyfill: {
        name: 'rollup/parseAst',
        packageDir: '/project/node_modules/rollup',
        version: '4.70.1',
      },
    });
  });
});
