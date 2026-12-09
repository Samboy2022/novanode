# 09 — Script Engine (Technical Spec)

Covers: `ScriptEngine`, `ModuleResolver`, `ModuleTransformer` (ESM → runtime calls), `TypeScriptStripper`, JSX,
`TransformCache`, evaluation sandbox, `EventLoopTracker`, stack traces.
Files: `src/engine/*`. Runs **only inside Process Workers**.

---

## 1. Why a custom module system

Browsers can run native ESM, but native modules in a worker cannot (a) resolve bare specifiers through
`node_modules` with `exports` conditions, (b) be loaded *synchronously* by `require()`, or (c) read from our VFS
without a network round-trip per file. So every module is loaded from WorkerVFS, transformed to a function
body, and compiled with an indirect `eval` of a wrapper (§4.5). One module system handles CJS and ESM, which also gives
correct interop.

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
For CommonJS the record is also the `module` object guest code sees. ESM records stay `linking` from link until
evaluation starts; ESM-only fields: `namespace`, `deps` (specifier → record, source order) and `body` (§4.4).
A CommonJS module that throws while loading is removed from the registry and from its parent's `children` (like Node).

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
- ESM: `format === 'esm'`, or a CJS-classified file (not `.cjs`/`.cts`) that fails to parse as a script but parses as a
  module (`import`/`export`, `import.meta`, top-level `await`) → ESM, like Node 22.12 module detection (logged at
  debug). The real format is settled at link time (`ScriptEngine.settleFormat`), so importers never bind a CJS
  namespace to what turns out to be an ES module; the compile result is reused.

### 4.2 TypeScriptStripper (blanking)
Goal: remove type syntax **without moving code**, so line/column positions in stack traces stay exact and no source map is needed.
- Implementation: tokenizer-driven state machine over the source (not a full TS parser), replacing removed characters with spaces (newlines kept).
- Removes: type annotations (`: T` in params, vars, returns, class fields), `interface` and `type` declarations (whole statement), generic parameter lists on declarations and calls (`foo<T>(x)` → `foo   (x)`), `as T`, `satisfies T`, non-null `!` postfix, `implements` clauses, `declare` statements, `abstract` modifiers, access modifiers (`public/private/protected/readonly`), `import type` / `export type` / inline `type` specifiers, overload signatures (function declarations without body), definite assignment `!:`, `this` parameters.
- **Transforms (not blank):** `enum` → IIFE object (same line count: emitted on the enum's first line, padded); `namespace` with values → IIFE; parameter properties (`constructor(private x)`) → assignments inserted at the start of the constructor body on the same line; `import x = require('y')` → `const x = require('y')`.
- Ambiguity: `a < b > (c)` in `.ts` (generic call vs comparison) — follow TypeScript's rule: treat as generic call if the closing `>` is followed by `(` or a template and the content parses as type args.
- Unsupported → fall back to `esbuild-wasm`'s `transform` (`loader: 'ts'`) with source maps; mark module `usedFallback` (slower path). Decorators (TC39 2023-05 and legacy `experimentalDecorators`) always use the fallback.
  The stripper throws `TsStripError` for: decorators, `export =`, `export import`, `<T>x` assertions, computed enum
  members, `export { … }` inside a namespace. The fallback must be **synchronous** (`require()` is), so it is an
  injected `TsFallback.transformSync`; until the Phase 10 esbuild polyfill provides one in the browser, these files
  fail with a `SyntaxError` naming the feature and the missing fallback (tests inject Node's esbuild).
- `import x = require('y')` becomes `const x = require('y')`, so it works in CommonJS modules only (TypeScript rejects
  it in ES modules too).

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
- **Hoisting order / link phase:** the output is the body of a **generator** (async generator with TLA). Line 1
  starts with `"use strict";var __m0=__import("m"),…;__export(…);__exportStar(…);yield;` and the original line 1
  follows. Linking runs the generator to that `yield`: namespaces of dependencies are bound and this module's export
  getters exist **before any module of the graph evaluates**, so cyclic importers can call hoisted functions and get a
  `ReferenceError` (TDZ) for uninitialised `let`/`const`/`class`, like Node. Evaluation resumes the generator after the
  dependencies were evaluated in order.
- References to imports become member accesses (`x` → `__m0.x`): **line** numbers never change, but the **column** on
  a line that uses an imported binding moves right by the inserted text (S5.3 AC7 requires identical lines).
- `export default function () {}` becomes a hoisted `function __default` whose `name` is set back to `default`.
- **CJS interop:** `__import` of a CJS module returns a namespace `{ default: module.exports, ...namedFromCjsLexer }`. Named exports are detected with `cjs-module-lexer` semantics (we port the lexer's heuristics: `exports.x =`, `module.exports = { x }`, `Object.defineProperty(exports, 'x')`, `__esModule` reexports).
- **CJS interop details:** the namespace is lazy: `default` is always `module.exports`; named keys are the lexer's
  names (incl. re-exports, resolved recursively) plus the actual own keys once the module has loaded.
- **`require(esm)`:** allowed (Node 22.12+ behaviour) when the not-yet-evaluated ESM graph has no top-level await; otherwise throw `ERR_REQUIRE_ASYNC_MODULE`. Returns the namespace object; if it has a `"module.exports"` export, return that. A TLA module that already finished evaluating (e.g. loaded earlier through `import()`) is returned without error.

### 4.5 Wrapper and evaluation
```ts
// One indirect eval per module; the header shares line 1 with the module's first line, so stack line numbers
// equal source line numbers (a `new Function` body would start two lines down).
const src =
  '(function (window, document, self, importScripts, location, postMessage, onmessage, close, indexedDB, caches) {' +
  ' return function (exports, require, module, __filename, __dirname, __dynamicImport) {' +   // CJS
  // ESM: ' return function* (__import, __export, __exportStar, __dynamicImport, __importMeta) {' (async function* with TLA)
  code + '\n}})\n//# sourceURL=' + url;
const fn = indirectEval(src)();            // outer call leaves the shadowed browser globals undefined (10 §8)
fn.call(thisValue, ...);                   // CJS: this = module.exports; ESM: this = undefined
```
- The **outer** function shadows browser-only globals; the module lives in the **inner** function, so guest
  declarations such as `const self = this` or `let location` are not redeclaration errors.
- ESM gets only the ESM helpers (no `require`/`module`/`exports`/`__filename`/`__dirname`, as in Node).
- `sourceURL` is the plain path for CommonJS and the `file:///` URL for ESM, so V8 stacks read exactly like Node's
  (`at f (/project/a.js:3:9)`, `at file:///project/a.mjs:3:9`). The inner function's `name` is set to
  `Object.<anonymous>` (CJS) / `<anonymous>` (ESM) so top-level frames match Node instead of V8's `eval`.
- `indirectEval` is `globalThis.eval` captured when the engine loads (guest code may replace `eval`).
- Global scope = worker global (`globalThis`) with Node globals installed. **No `with`/Proxy sandbox for normal modules** (performance). `vm.runInNewContext` uses a Proxy-based context (10 §vm).
- Strict mode: ESM always strict (`"use strict";` is the first statement of the generator, on line 1); CJS sloppy unless the file says otherwise.
- `-e`/`-p` code runs like Node's `[eval]`: `require`, `module`, `exports`, `__filename = '[eval]'`, `__dirname = '.'`
  are set on the global and the code is evaluated in global scope (its completion value is what `-p` prints).
  `--input-type=module` (or detected module syntax) runs it as the ES module `<cwd>/[eval1]`.

### 4.6 TransformCache
Key: `sha1(path) + ':' + mtimeMs + ':' + contentHash(fnv1a64) + ':' + TRANSFORMER_VERSION + ':' + flags`.
Tier 1: in-worker `Map` (LRU 2,000 entries). Tier 2: IndexedDB `nn-transform` (shared by all workers, written async).
Cache stores the final function body string plus its metadata (`format`, `imports`, `hasTLA`, line-1 offset).
Invalidation is implicit through `mtimeMs` + hash.
- `require()` is synchronous and IndexedDB is not, so tier 2 is read **ahead**: each entry point stores a manifest of
  the keys its last run used (`manifest:<sha1(entry)>:<version>`); `node <entry>` prefetches those into tier 1 before
  running. Files that changed simply miss.
- Pending tier-2 writes keep the event loop alive (`TransformCache.onWrite` → `EventLoopTracker.track`), otherwise
  the worker would be terminated mid-transaction on a fast exit. `process.exit()` does not wait for them.
- Tier-2 LRU: entries carry `size` and `atime` (index); over budget → delete oldest down to 90 %.

## 5. Top-level await & async graphs
If any module in an import graph is async, `__import` of it from an async importer awaits `evaluationPromise`.
The entry point is always loaded via `loadModule(entry)` which handles async graphs. Ordering follows the spec:
dependencies' evaluation promises are awaited in order before the importer's body runs. While the entry's promise
is pending, the idle check still runs: if nothing is ref'd, the process prints
`Warning: Detected unsettled top-level await at <url>` and exits 13.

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
- Implementation: `setTimeout`/`setInterval` return Node `Timeout` objects (`ref`, `unref`, `hasRef`, `refresh`,
  `close`, `[Symbol.toPrimitive]`; the callback is stored as `_onTimeout`, so V8 frames read like Node's);
  `setImmediate` drains through a `MessageChannel`. The idle check runs in a fresh native `setTimeout(0)` after a ref
  is released or a tracked callback ran. If `beforeExit` listeners scheduled ref'd work (the tracker's `generation`
  advanced), the loop continues and `beforeExit` fires again at the next idle; otherwise the process exits with
  `process.exitCode ?? 0`.
- Browser-native async work is ref'd like libuv work in Node: guest `fetch` (via the worker's `FetchHook`),
  `WebAssembly.compile/instantiate(Streaming)` and `crypto.subtle.*`.
- `process.stdin`: data that arrives before a `data` listener is buffered and delivered (then `end`) once one is
  attached, like a paused Node stream; `end` never fires while read data is pending.
- Stdio flush timers and the tracker itself use native timers captured before guest globals are installed.

## 7. Errors and stack traces
- Uncaught exception → print `err.stack` to stderr in Node's format (`file:///…` paths shown as plain paths), plus the code frame for SyntaxErrors (file:line:col with caret) → exit 1.
- Unhandled rejection → Node default (`--unhandled-rejections=throw`): print and exit 1.
- Transform/parse errors are converted to `SyntaxError` with correct file, line and column.
- `Error.prepareStackTrace` and `Error.captureStackTrace` are supported (Chromium natively; Firefox shim via parsing `stack`).
- Uncaught output leaves out frames of NovaNode itself (`http(s):`/`blob:` URLs of the worker bundle and the internal
  generator `next` frame); Gecko/WebKit frames are rewritten to `    at fn (file:line:col)`. Errors with own
  properties print them after the stack (`{ code: 'MODULE_NOT_FOUND', … }`), thrown primitives print as
  `Uncaught 'x'`, and non-error rejections print Node's `[UnhandledPromiseRejection: …]` block. Handlers:
  `uncaughtException` / `unhandledRejection` listeners take over (a throwing handler → exit 7).
- **WebKit limitation:** JavaScriptCore ignores `//# sourceURL` for eval'd code, so `Error.stack` frames of guest
  modules carry function names but no file/line in Safari (BUILD-PLAN §19). Chromium (and Gecko) give exact paths.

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
