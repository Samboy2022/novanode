// @ts-check
/**
 * Canonical module-resolution fixture specification covering every edge case in 09 §3.2 (S5.1).
 *
 * Stored as data (rather than literal `node_modules/` directories on disk) because `.gitignore`
 * ignores `node_modules/` at every depth. Both `scripts/node-reference/resolution.gen.mjs` (real
 * Node 22) and `tests/unit/engine/resolver.test.ts` (MemoryVolume / WorkerVFS) materialise this
 * exact tree under `/project` (or a real temp directory mapped to `/project`).
 */

/** @type {Array<{ path: string, content?: string, symlink?: string }>} */
export const RESOLUTION_FILES = [
  // Root package with self-reference (`my-app`) and `#imports`
  {
    path: '/package.json',
    content: JSON.stringify(
      {
        name: 'my-app',
        version: '1.0.0',
        type: 'module',
        exports: {
          '.': './src/index.mjs',
          './sub': {
            import: './src/sub.mjs',
            require: './src/sub.cjs',
          },
        },
        imports: {
          '#env': {
            node: {
              import: './src/env-node.mjs',
              require: './src/env-node.cjs',
            },
            default: './src/env-default.mjs',
          },
          '#utils/*': './src/utils/*.mjs',
          '#pkg-alias': 'sugar-pkg',
        },
      },
      null,
      2,
    ),
  },
  { path: '/src/index.mjs', content: 'export const root = true;\n' },
  { path: '/src/caller.cjs', content: 'module.exports = true;\n' },
  { path: '/src/sub.mjs', content: 'export const sub = "esm";\n' },
  { path: '/src/sub.cjs', content: 'module.exports = "cjs";\n' },
  { path: '/src/env-node.mjs', content: 'export default "node-esm";\n' },
  { path: '/src/env-node.cjs', content: 'module.exports = "node-cjs";\n' },
  { path: '/src/env-default.mjs', content: 'export default "default";\n' },
  { path: '/src/utils/math.mjs', content: 'export const add = (a, b) => a + b;\n' },
  { path: '/src/rel-target.js', content: 'export const rel = 1;\n' },
  { path: '/src/data.json', content: '{"ok":true}\n' },
  { path: '/src/cjs-dir/package.json', content: JSON.stringify({ type: 'commonjs' }) },
  { path: '/src/cjs-dir/caller.js', content: 'module.exports = 1;\n' },
  { path: '/src/cjs-dir/folder-main/package.json', content: JSON.stringify({ main: './custom.js' }) },
  { path: '/src/cjs-dir/folder-main/custom.js', content: 'module.exports = "custom";\n' },
  { path: '/src/cjs-dir/folder-idx/index.js', content: 'module.exports = "idx";\n' },

  // 1. `exports` sugar (`"exports": "./index.js"`)
  {
    path: '/node_modules/sugar-pkg/package.json',
    content: JSON.stringify({ name: 'sugar-pkg', version: '1.0.0', exports: './lib/entry.js' }),
  },
  { path: '/node_modules/sugar-pkg/lib/entry.js', content: 'module.exports = "sugar";\n' },
  { path: '/node_modules/sugar-pkg/lib/secret.js', content: 'module.exports = "secret";\n' },

  // 2. `exports` arrays with fallbacks
  {
    path: '/node_modules/fallback-pkg/package.json',
    content: JSON.stringify({
      name: 'fallback-pkg',
      exports: {
        '.': ['unsupported:scheme', './dist/ok.js'],
        './cond': [{ browser: './dist/browser.js' }, './dist/node-fallback.js'],
      },
    }),
  },
  { path: '/node_modules/fallback-pkg/dist/ok.js', content: 'module.exports = "ok";\n' },
  { path: '/node_modules/fallback-pkg/dist/node-fallback.js', content: 'module.exports = "fallback";\n' },

  // 3 & 4. Subpath pattern `./features/*.js` + `null` target restriction
  {
    path: '/node_modules/pattern-pkg/package.json',
    content: JSON.stringify({
      name: 'pattern-pkg',
      exports: {
        '.': './index.js',
        './features/*.js': './src/features/*.js',
        './features/internal.js': null,
        './blocked/*': null,
        './*': './src/*',
      },
    }),
  },
  { path: '/node_modules/pattern-pkg/index.js', content: 'module.exports = "root";\n' },
  { path: '/node_modules/pattern-pkg/src/features/auth.js', content: 'module.exports = "auth";\n' },
  { path: '/node_modules/pattern-pkg/src/features/internal.js', content: 'module.exports = "internal";\n' },
  { path: '/node_modules/pattern-pkg/src/blocked/secret.js', content: 'module.exports = "blocked";\n' },

  // 5 & 6. Nested conditions + `browser` field ignored (both top-level `browser` and `exports.browser`)
  {
    path: '/node_modules/cond-pkg/package.json',
    content: JSON.stringify({
      name: 'cond-pkg',
      browser: './browser-legacy.js',
      main: './legacy-node.js',
      exports: {
        '.': {
          browser: './browser-exp.js',
          node: {
            import: './node-esm.mjs',
            require: './node-cjs.cjs',
          },
          default: './default.js',
        },
        './sync-esm': {
          'module-sync': './sync.mjs',
          require: './fallback.cjs',
        },
      },
    }),
  },
  { path: '/node_modules/cond-pkg/browser-legacy.js', content: 'module.exports = "wrong";\n' },
  { path: '/node_modules/cond-pkg/browser-exp.js', content: 'module.exports = "wrong";\n' },
  { path: '/node_modules/cond-pkg/node-esm.mjs', content: 'export default "node-esm";\n' },
  { path: '/node_modules/cond-pkg/node-cjs.cjs', content: 'module.exports = "node-cjs";\n' },
  { path: '/node_modules/cond-pkg/default.js', content: 'module.exports = "default";\n' },
  { path: '/node_modules/cond-pkg/sync.mjs', content: 'export default "sync";\n' },
  { path: '/node_modules/cond-pkg/fallback.cjs', content: 'module.exports = "fallback";\n' },

  // Legacy package with top-level `browser` + `module` + `main` (no `exports`): Node must pick `main`
  {
    path: '/node_modules/legacy-browser-pkg/package.json',
    content: JSON.stringify({
      name: 'legacy-browser-pkg',
      browser: './browser.js',
      module: './esm.js',
      main: './node-main.js',
    }),
  },
  { path: '/node_modules/legacy-browser-pkg/browser.js', content: 'module.exports = "browser";\n' },
  { path: '/node_modules/legacy-browser-pkg/esm.js', content: 'export default "esm";\n' },
  { path: '/node_modules/legacy-browser-pkg/node-main.js', content: 'module.exports = "node";\n' },

  // 7. Scoped package `@scope/pkg` and `@scope/pkg/helper`
  {
    path: '/node_modules/@scope/pkg/package.json',
    content: JSON.stringify({
      name: '@scope/pkg',
      type: 'module',
      exports: {
        '.': './index.js',
        './helper': './lib/helper.js',
      },
    }),
  },
  { path: '/node_modules/@scope/pkg/index.js', content: 'export const scoped = true;\n' },
  { path: '/node_modules/@scope/pkg/lib/helper.js', content: 'export const helper = true;\n' },

  // 8. Deep `node_modules` nesting (`outer` has nested `shared@2`, root has `shared@1` + `root-only`)
  {
    path: '/node_modules/shared/package.json',
    content: JSON.stringify({ name: 'shared', version: '1.0.0', main: 'v1.js' }),
  },
  { path: '/node_modules/shared/v1.js', content: 'module.exports = "v1";\n' },
  {
    path: '/node_modules/root-only/package.json',
    content: JSON.stringify({ name: 'root-only', version: '1.0.0' }),
  },
  { path: '/node_modules/root-only/index.js', content: 'module.exports = "root-only";\n' },
  {
    path: '/node_modules/outer/package.json',
    content: JSON.stringify({ name: 'outer', version: '1.0.0', main: 'index.js' }),
  },
  { path: '/node_modules/outer/index.js', content: 'module.exports = "outer";\n' },
  {
    path: '/node_modules/outer/node_modules/shared/package.json',
    content: JSON.stringify({ name: 'shared', version: '2.0.0', main: 'v2.js' }),
  },
  { path: '/node_modules/outer/node_modules/shared/v2.js', content: 'module.exports = "v2";\n' },

  // 9. Symlinked workspace package (`node_modules/linked-pkg -> ../packages/linked-pkg`)
  {
    path: '/packages/linked-pkg/package.json',
    content: JSON.stringify({ name: 'linked-pkg', main: './real.js' }),
  },
  { path: '/packages/linked-pkg/real.js', content: 'module.exports = "linked";\n' },
  { path: '/node_modules/linked-pkg', symlink: '../packages/linked-pkg' },
];

/**
 * Resolution query table tested against both real Node 22 and `ModuleResolver`.
 * @type {Array<{ label: string, specifier: string, parent: string, mode: 'require' | 'import' }>}
 */
export const RESOLUTION_CASES = [
  // Builtins
  { label: 'builtin bare fs (require)', specifier: 'fs', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'builtin node:fs (import)', specifier: 'node:fs', parent: '/src/index.mjs', mode: 'import' },
  { label: 'builtin subpath fs/promises', specifier: 'fs/promises', parent: '/src/index.mjs', mode: 'import' },

  // Relative & directory probing
  { label: 'relative exact file (import)', specifier: './rel-target.js', parent: '/src/index.mjs', mode: 'import' },
  { label: 'relative extension probe (require)', specifier: '../rel-target', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'relative json (require)', specifier: '../data', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'directory with package.json#main (require)', specifier: './folder-main', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'directory with index.js (require)', specifier: './folder-idx', parent: '/src/cjs-dir/caller.js', mode: 'require' },

  // exports sugar & unexported subpath
  { label: 'exports sugar root (require)', specifier: 'sugar-pkg', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'exports sugar root (import)', specifier: 'sugar-pkg', parent: '/src/index.mjs', mode: 'import' },
  { label: 'exports sugar unexported subpath (require)', specifier: 'sugar-pkg/lib/secret.js', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'exports sugar unexported subpath (import)', specifier: 'sugar-pkg/lib/secret.js', parent: '/src/index.mjs', mode: 'import' },

  // exports arrays with fallbacks
  { label: 'exports array scheme fallback', specifier: 'fallback-pkg', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'exports array condition fallback', specifier: 'fallback-pkg/cond', parent: '/src/cjs-dir/caller.js', mode: 'require' },

  // patterns & null targets
  { label: 'exports pattern match', specifier: 'pattern-pkg/features/auth.js', parent: '/src/index.mjs', mode: 'import' },
  { label: 'exports null exact target blocked', specifier: 'pattern-pkg/features/internal.js', parent: '/src/index.mjs', mode: 'import' },
  { label: 'exports null wildcard target blocked', specifier: 'pattern-pkg/blocked/secret.js', parent: '/src/cjs-dir/caller.js', mode: 'require' },

  // nested conditions & browser ignored
  { label: 'nested conditions (import -> node-esm)', specifier: 'cond-pkg', parent: '/src/index.mjs', mode: 'import' },
  { label: 'nested conditions (require -> node-cjs)', specifier: 'cond-pkg', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'module-sync condition in require mode', specifier: 'cond-pkg/sync-esm', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'legacy browser/module/main ignores browser & module', specifier: 'legacy-browser-pkg', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'legacy subpath probing without exports', specifier: 'legacy-browser-pkg/esm', parent: '/src/cjs-dir/caller.js', mode: 'require' },

  // scoped packages
  { label: 'scoped root (import)', specifier: '@scope/pkg', parent: '/src/index.mjs', mode: 'import' },
  { label: 'scoped subpath (import)', specifier: '@scope/pkg/helper', parent: '/src/index.mjs', mode: 'import' },
  { label: 'scoped unexported subpath', specifier: '@scope/pkg/lib/helper.js', parent: '/src/index.mjs', mode: 'import' },

  // self-reference
  { label: 'self-reference root (import)', specifier: 'my-app', parent: '/src/utils/math.mjs', mode: 'import' },
  { label: 'self-reference subpath (import)', specifier: 'my-app/sub', parent: '/src/index.mjs', mode: 'import' },
  { label: 'self-reference subpath (require)', specifier: 'my-app/sub', parent: '/src/caller.cjs', mode: 'require' },
  { label: 'self-reference stops at nested package.json boundary', specifier: 'my-app/sub', parent: '/src/cjs-dir/caller.js', mode: 'require' },

  // #imports
  { label: '#imports nested condition (import)', specifier: '#env', parent: '/src/index.mjs', mode: 'import' },
  { label: '#imports nested condition (require)', specifier: '#env', parent: '/src/caller.cjs', mode: 'require' },
  { label: '#imports stops at nested package.json without imports (require)', specifier: '#env', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: '#imports pattern', specifier: '#utils/math', parent: '/src/index.mjs', mode: 'import' },
  { label: '#imports external package alias', specifier: '#pkg-alias', parent: '/src/index.mjs', mode: 'import' },
  { label: '#imports missing throws ERR_PACKAGE_IMPORT_NOT_DEFINED', specifier: '#nope', parent: '/src/index.mjs', mode: 'import' },

  // deep node_modules nesting
  { label: 'root resolves shared@1', specifier: 'shared', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'nested outer resolves shared@2', specifier: 'shared', parent: '/node_modules/outer/index.js', mode: 'require' },
  { label: 'nested outer walks up to root-only', specifier: 'root-only', parent: '/node_modules/outer/index.js', mode: 'require' },

  // symlink realpath
  { label: 'symlinked package resolves to realpath', specifier: 'linked-pkg', parent: '/src/cjs-dir/caller.js', mode: 'require' },

  // missing packages
  { label: 'missing bare package (require)', specifier: 'does-not-exist', parent: '/src/cjs-dir/caller.js', mode: 'require' },
  { label: 'missing bare package (import)', specifier: 'does-not-exist', parent: '/src/index.mjs', mode: 'import' },
];
