# 09 — Script Engine (Technical Spec)

Covers: `ScriptEngine`, `ModuleResolver`, `ModuleTransformer` (ESM → runtime calls), `TypeScriptStripper`, JSX,
`TransformCache`, evaluation sandbox, `EventLoopTracker`, stack traces.
Files: `src/engine/*`. Runs **only inside Process Workers**.

---

## 1. Why a custom module system

Browsers can run native ESM, but native modules in a worker cannot (a) resolve bare specifiers through
`node_modules` with `exports` conditions, (b) be loaded *synchronously* by `require()`, or (c) read from our VFS
without a network round-trip per file. So every module is loaded from WorkerVFS, transformed to a function
body, and evaluated with `new Function`. One module system handles CJS and ESM, which also gives correct interop.

## 2. Module record

```ts
interface ModuleRecord {
  id: string;                    // absolute resolved path, or 'node:fs' for builtins
  format: 'cjs' | 'esm' | 'json' | 'builtin' | 'wasm' | 'addon';
  exports: any;                  // CJS: module.exports; ESM: namespace object with getters
  status: 'unlinked' | 'linking' | 'evaluating' | 'evaluated' | 'errored';
  isAsync: boolean;              // ESM containing top-level await
  evaluationPromise?: Promise<void>;
  error?: unknown;
  parent?: ModuleRecord;
  children: ModuleRecord[];
  paths: string[];               // node_modules lookup paths (Module._nodeModulePaths)
}
```
Registry: `Map<id, ModuleRecord>`, exposed as `require.cache` (CJS) — deleting a key forces reload (used by some tools).

## 3. ModuleResolver

### 3.1 Algorithm (`resolve(specifier, parentPath, mode: 'require' | 'import')`)
1. **Builtins:** strip `node:` prefix; if in the builtin registry → `{ id: 'node:' + name, format: 'builtin' }`. Bare `node:x` that is unknown → `ERR_UNKNOWN_BUILTIN_MODULE`.
2. **Package polyfill overrides:** names in the polyfill map (`esbuild`, `rollup`, `rolldown`, `lightningcss`, `@tailwindcss/oxide`, `fsevents`, `chokidar`*) resolve to the NovaNode polyfill, **but only after** the package is found in `node_modules` (so `npm ls` and version checks still see the real package.json). *`chokidar` is wrapped, not replaced: real chokidar runs on top of our `fs.watch`; the override exists only for versions that require `fsevents`.
3. **`#imports`:** specifier starting with `#` → nearest parent `package.json` `imports` field via `resolve.exports`'s `imports()`.
4. **Relative / absolute:** `./`, `../`, `/`, or `file://` URL. Try in order: exact file; `+ .js .mjs .cjs .ts .tsx .mts .cts .jsx .json .node`; if directory: `package.json#main` (CJS only), then `index` + same extensions. ESM mode (`import`) in strict Node is extension-required; we **allow** probing (Vite/TS users rely on it) but log a debug note.
5. **Bare specifier** `pkg` or `@scope/pkg/sub`:
   - Split into `name` + `subpath`.
   - **Self-reference:** if nearest parent `package.json` has the same `name` and `exports` → resolve there.
   - Walk `node_modules` from the parent dir up to `/`: `dir/node_modules/name`. First existing directory wins.
   - If its `package.json` has `exports`: `resolve.exports(pkg, subpath, { conditions })` where conditions are
     `['node', 'import' | 'require', 'module-sync', 'default']` + user conditions (`--conditions`, Vite's `development`). Missing → `ERR_PACKAGE_PATH_NOT_EXPORTED`.
   - Else: subpath → file probing; root → `main`, else `index.js`. (`module` field only when a bundler asks via conditions; Node ignores it.)
6. **Symlinks:** resolve real path (`fs.realpathSync`) unless `--preserve-symlinks`.
7. **Format:** `.mjs/.mts` → esm; `.cjs/.cts` → cjs; `.js/.ts/.jsx/.tsx` → nearest `package.json` `type` (`module` → esm, else cjs); `.json` → json; `.node` → addon (throws `ERR_NATIVE_ADDON` unless a WASM companion polyfill exists); `.wasm` with `--experimental-wasm-modules` → wasm (P2).
8. **Cache:** `resolutionCache: Map<parentDir + '\0' + specifier + '\0' + mode, Result>`; cleared for affected prefixes on `vfs-sync` / `vfs-invalidate`. `package.json` reads cached in `pkgJsonCache`.

### 3.2 Edge cases to test
`exports` sugar (`"exports": "./index.js"`), arrays with fallbacks, `null` targets, pattern `./features/*.js`,
nested conditions, `browser` field **ignored** (we are Node), scoped packages, a package that `require`s its own
name, deep `node_modules` nesting, Windows-style paths in package.json (normalise `\\`).

## 4. Transform pipeline

```
source bytes ─▶ decode UTF-8 (strip BOM) ─▶ [TS strip] ─▶ [JSX] ─▶ [ESM → runtime] ─▶ wrap ─▶ new Function ─▶ evaluate
                                     each step skipped if not needed; result cached
```

### 4.1 Detection
- TS: extension `.ts .tsx .mts .cts`. (Type-stripping of `.js` never.)
- JSX: `.jsx .tsx`, or `.js` files containing JSX **only if** a quick scan finds `<[A-Za-z]` after `return`/`(`/`=` and acorn fails without JSX (fallback parse).
- ESM: `format === 'esm'`, or CJS file that contains `import`/`export` at top level when parse as script fails → treat as ESM (common in misconfigured packages; log warning).

### 4.2 TypeScriptStripper (blanking)
Goal: remove type syntax **without moving code**, so line/column positions in stack traces stay exact and no source map is needed.
- Implementation: tokenizer-driven state machine over the source (not a full TS parser), replacing removed characters with spaces (newlines kept).
- Removes: type annotations (`: T` in params, vars, returns, class fields), `interface` and `type` declarations (whole statement), generic parameter lists on declarations and calls (`foo<T>(x)` → `foo   (x)`), `as T`, `satisfies T`, non-null `!` postfix, `implements` clauses, `declare` statements, `abstract` modifiers, access modifiers (`public/private/protected/readonly`), `import type` / `export type` / inline `type` specifiers, overload signatures (function declarations without body), definite assignment `!:`, `this` parameters.
- **Transforms (not blank):** `enum` → IIFE object (same line count: emitted on the enum's first line, padded); `namespace` with values → IIFE; parameter properties (`constructor(private x)`) → assignments inserted at the start of the constructor body on the same line; `import x = require('y')` → `const x = require('y')`.
- Ambiguity: `a < b > (c)` in `.ts` (generic call vs comparison) — follow TypeScript's rule: treat as generic call if the closing `>` is followed by `(` or a template and the content parses as type args.
- Unsupported → fall back to `esbuild-wasm`'s `transform` (`loader: 'ts'`) with source maps; mark module `usedFallback` (slower path). Decorators (TC39 2023-05 and legacy `experimentalDecorators`) always use the fallback.

### 4.3 JSX
Use `acorn-jsx` + a small transform: automatic runtime (`react/jsx-runtime`, `_jsx/_jsxs/_Fragment`) by default, classic (`React.createElement`) when `/** @jsx */` pragma or tsconfig says so. Read `tsconfig.json` `jsx` / `jsxImportSource` once per project root.

### 4.4 ModuleTransformer (ESM → runtime)
Input: ESTree from `acorn` (`ecmaVersion: 'latest'`, `sourceType: 'module'`, `allowHashBang`, locations on).
Output: function body using these runtime helpers (injected as parameters):

| ESM syntax | Emitted code |
|---|---|
| `import x from 'm'` | `const __m0 = __import('m');` + references to `x` rewritten to `__m0.default` |
| `import { a as b } from 'm'` | references to `b` → `__m0.a` (live binding by member access) |
| `import * as ns from 'm'` | `const ns = __import('m');` |
| `import 'm'` | `__import('m');` |
| `export const a = 1` | `const a = 1;` + `__export('a', () => a)` hoisted to top |
| `export function f(){}` | unchanged declaration + hoisted `__export('f', () => f)` |
| `export default expr` | `const __default = expr; __export('default', () => __default)` |
| `export { a as b }` | `__export('b', () => a)` |
| `export * from 'm'` | `__exportStar(__import('m'))` |
| `export { x } from 'm'` | `__export('x', () => __import('m').x)` |
| `import(expr)` | `__dynamicImport(expr)` → Promise of namespace |
| `import.meta` | `__importMeta` = `{ url: 'file:///path', filename, dirname, resolve(s) }` |
| `await` at top level | module body wrapped as `async function`, `isAsync = true` |

- Rewriting references uses scope analysis (`acorn-walk` + own scope tracker) so shadowed names aren't rewritten. Writes use **`magic-string`-style** edits on the original text, keeping line numbers.
- **Hoisting order:** all `__import` calls are emitted in source order at the top **before** evaluating the body (ESM link phase); `__export` getters registered before body runs, so circular imports see TDZ-like `undefined`/ReferenceError behaviour close to Node.
- **CJS interop:** `__import` of a CJS module returns a namespace `{ default: module.exports, ...namedFromCjsLexer }`. Named exports are detected with `cjs-module-lexer` semantics (we port the lexer's heuristics: `exports.x =`, `module.exports = { x }`, `Object.defineProperty(exports, 'x')`, `__esModule` reexports).
- **`require(esm)`:** allowed (Node 22.12+ behaviour) when the ESM graph has no top-level await; otherwise throw `ERR_REQUIRE_ASYNC_MODULE`. Returns the namespace object; if it has `__esModule`-style `module.exports` export, return that.

### 4.5 Wrapper and evaluation
```ts
const fn = new Function(
  'exports', 'require', 'module', '__filename', '__dirname',
  '__import', '__export', '__exportStar', '__dynamicImport', '__importMeta',
  // browser-only globals shadowed as undefined parameters (10 §8):
  'window', 'document', 'self', 'importScripts', 'location', 'postMessage', 'onmessage', 'close',
  code + '\n//# sourceURL=' + fileUrl);
fn.call(thisValue, ...);   // CJS: this = module.exports; ESM: this = undefined
```
- `sourceURL` makes DevTools and `Error.stack` show the real file path.
- Global scope = worker global (`globalThis`) with Node globals installed. **No `with`/Proxy sandbox for normal modules** (performance). `vm.runInNewContext` uses a Proxy-based context (10 §vm).
- Strict mode: ESM always strict (prefix `"use strict";` on the same line as the first statement); CJS sloppy unless the file says otherwise.

### 4.6 TransformCache
Key: `sha1(path) + ':' + mtimeMs + ':' + contentHash(fnv1a64) + ':' + TRANSFORMER_VERSION + ':' + flags`.
Tier 1: in-worker `Map` (LRU 2,000 entries). Tier 2: IndexedDB `nn-transform` (shared by all workers, written async).
Cache stores the final function body string. Invalidation is implicit through `mtimeMs` + hash.

## 5. Top-level await & async graphs
If any module in an import graph is async, `__import` of it from an async importer awaits `evaluationPromise`.
The entry point is always loaded via `loadModule(entry)` which handles async graphs. Ordering follows the spec:
dependencies' evaluation promises are awaited in order before the importer's body runs.

## 6. EventLoopTracker
Tracks ref'd handles to decide when a process may exit (FR-5.7).

| Handle | Ref by default | Source |
|---|---|---|
| `setTimeout` / `setInterval` | yes (`unref()` supported) | timers polyfill |
| `setImmediate` | yes | implemented via `MessageChannel` |
| `http.Server` listening | yes | net/http polyfill |
| sockets / WS connections | yes | net/ws polyfill |
| `fs.watch` / chokidar watchers | yes (unless `persistent: false`) | fs polyfill |
| `process.stdin` with `data` listener / resumed | yes | process polyfill |
| child processes | yes until exit | child_process polyfill |
| pending async-call to kernel | yes | WorkerVFS |
| Promise pending | **no** (Node exits with pending promises; unsettled TLA → exit 13 warning) | — |

`idle` check runs after each macrotask: `refCount === 0` and no queued macrotasks → `beforeExit` → exit.

## 7. Errors and stack traces
- Uncaught exception → print `err.stack` to stderr in Node's format (`file:///…` paths shown as plain paths), plus the code frame for SyntaxErrors (file:line:col with caret) → exit 1.
- Unhandled rejection → Node default (`--unhandled-rejections=throw`): print and exit 1.
- Transform/parse errors are converted to `SyntaxError` with correct file, line and column.
- `Error.prepareStackTrace` and `Error.captureStackTrace` are supported (Chromium natively; Firefox shim via parsing `stack`).

## 8. Performance targets
| Operation | Target |
|---|---|
| Resolve (cached) | < 5 µs |
| Transform 1,000-line TS file (strip path) | < 8 ms |
| Require graph of Vite 8 (≈ 300 modules, warm transform cache) | < 400 ms |
| Cold first run of Vite (no transform cache) | < 2.5 s |

## 9. Tests (see 15)
Node's own `test/es-module` and `test/parallel/test-module-*` cases ported where practical; resolver fixtures per
edge case in §3.2; TS strip golden files (input → output with identical line count); circular-import fixtures;
TLA ordering fixtures; stack-trace line accuracy test.
