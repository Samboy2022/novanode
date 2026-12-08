# 12 — In-Browser Package Manager (Technical Spec)

Covers: `RegistryClient`, `MetadataCache`, `VersionResolver`, `TreeBuilder`, lockfile v3, `ArchiveExtractor`,
`TarballCache`, `DependencyInstaller` (job state machine), `BinShimGenerator`, `WasmCompanionSeeder`, the `npm` CLI and `npx`.
Files: `src/packages/*`, `src/persistence/{tarball,metadata}-cache.ts`.

---

## 1. Where it runs
- The **`npm` command** runs in a Process Worker (so it has stdio, exit codes, works in pipelines).
- The **install engine** (`DependencyInstaller`) runs in the **kernel**, because it writes thousands of files into MemoryVolume (single writer) and owns the caches. The worker sends `npm-install` and streams `npm-progress` back (08 §8).
- CPU-heavy steps (gunzip, tar parsing, sha512) run in a dedicated **install worker** (a pooled worker with no guest code) and return file batches as transferable buffers; the kernel only applies `applyBatch` (chunks of ≤ 500 files per tick to keep the main thread responsive).

## 2. RegistryClient
```ts
class RegistryClient {
  constructor(opts: { registryUrl: string; cache: MetadataCache; fetchImpl?: typeof fetch; concurrency: 12 });
  packument(name: string): Promise<AbbreviatedPackument>;  // GET {registry}/{name-escaped}
  tarball(url: string, integrity: string): Promise<Uint8Array>; // via TarballCache
}
```
- Header `Accept: application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8`.
- Scoped names escaped: `@scope/pkg` → `@scope%2fpkg`.
- Retries: 3 with exponential backoff (300 ms, 900 ms, 2.7 s) on network errors and 5xx/429 (`Retry-After` honoured).
- **404 detection:** the public registry omits CORS headers on 404, so the browser shows a generic `TypeError`. Strategy: on `TypeError` after retries, issue one probe to `{registry}/-/v1/search?text=<name>&size=1`; if the name is absent → `ERR_PACKAGE_NOT_FOUND` (exit 1, `npm ERR! 404 Not Found - <name>`), else `ERR_REGISTRY_UNREACHABLE`. With the NovaNode registry proxy, 404s arrive properly.
- `MetadataCache`: IDB, TTL 10 min (configurable), `ETag`/`If-None-Match` revalidation; offline → serve stale with a warning.

## 3. Resolution (`VersionResolver`)
Input: root `package.json` (+ existing lockfile) + requested specs. Output: `InstallPlan`.

1. If a lockfile exists and satisfies all root ranges → **lockfile mode**: no resolution, use locked versions/integrity (deterministic, NFR-13).
2. Else BFS over dependencies with a priority queue (shallow first). For each `(name, range)`:
   - Spec kinds: semver range, dist-tag (`latest`, `next`), exact version, `npm:other@range` alias, `file:`/`link:` (local folders in VFS), `git+https://github.com/...` (P2: via codeload tarball URL), `https://…tgz` URL.
   - Pick the **highest version satisfying the range** (ignoring prereleases unless the range includes them), preferring a version already chosen for that name if it satisfies (dedupe).
   - Skip `deprecated` silently but record for `npm WARN deprecated`.
3. `peerDependencies`: auto-install missing peers (npm ≥ 7 behaviour); conflicting peers → `ERR_PEER_CONFLICT` with the chain, unless `--legacy-peer-deps` (ignore) or `--force`.
4. `optionalDependencies`: evaluate `os`/`cpu`/`libc` against `{ os: 'linux', cpu: 'x64', libc: 'glibc' }`, **but** native platform packages (`@esbuild/linux-x64`, `@rollup/rollup-linux-x64-gnu`, `@tailwindcss/oxide-linux-x64-gnu`, `lightningcss-linux-x64-gnu`, `@rolldown/binding-linux-x64-gnu`) are **skipped** — they contain `.node` binaries we can't load. Failures of optional deps never fail the install.
5. Business rule (02 §7.4): if both `react` and `react-dom` are in the plan with different versions → fail with `ERR_PEER_CONFLICT` unless `--force`.

## 4. Tree building (hoisting)
Mirror npm v7+ layout:
- Place each package at the **highest** `node_modules` level where no conflicting version exists and where every dependent would resolve to it by Node's lookup rule.
- On conflict, nest under the dependent: `node_modules/a/node_modules/b`.
- Result is a list of `{ location: 'node_modules/a/node_modules/b', name, version, resolved, integrity, dev, optional, peer, bin, hasInstallScript }`.

## 5. Lockfile v3
Write `package-lock.json` with `lockfileVersion: 3`, `packages` map keyed by location (root key `""`), fields:
`version, resolved, integrity, dev, optional, peer, bin, engines, license, dependencies, peerDependencies, optionalDependencies, hasInstallScript`.
Keys sorted, 2-space JSON, trailing newline (byte-identical across runs).

## 6. Fetch & extract (`ArchiveExtractor`)
1. Up to 12 concurrent tarball downloads (configurable 4–16; default 8 on mobile via `navigator.connection.effectiveType`).
2. `TarballCache.get(integrity)` first (IDB, content-addressed). Miss → fetch → verify **SRI** (`sha512-…` via WebCrypto `digest('SHA-512')`; `sha1` legacy via noble) → `ERR_INTEGRITY` on mismatch → store.
3. Gunzip: `DecompressionStream('gzip')` streaming; fallback `pako.ungzip`.
4. Tar parse (USTAR + PAX + GNU long names): 512-byte headers, `size` octal, `typeflag` `0`/`\0` file, `5` dir, `2` symlink, `x`/`g` PAX headers (`path`, `linkpath`), `L` GNU long name. Strip the first path segment (usually `package/`, but some tarballs use another name — strip whatever it is).
5. Normalise modes: files `0644`, or `0755` if the tar says executable or the file is a `bin` target; dirs `0755`.
6. Security: reject entries with absolute paths, `..` segments after normalisation, or symlinks pointing outside the package dir (`ERR_TAR_PATH`).
7. Emit file batches `{ path, data, mode, mtime }` to the kernel; data buffers transferred.

## 7. Linking
- `BinShimGenerator`: for each `bin` entry create a **symlink** `node_modules/.bin/<name> → ../<pkg>/<target>` (exactly like npm on Linux) and set the target's EXEC bit. Do not generate wrapper scripts: tools such as Vite inspect `process.argv[1]` and expect the real file path. The shell resolves the symlink, reads the shebang (`#!/usr/bin/env node`) and runs the file with `node`.
- Remove packages that are no longer in the plan (uninstall / version change) via `rm` ops in the same batch.
- Touch `node_modules/.package-lock.json` (npm's hidden lockfile) for tool compatibility.
- Clear `node_modules/.vite` (business rule 02 §7.5).

## 8. Lifecycle scripts
Default **off** (FR-8.8). `npm install` prints a dim line listing packages with skipped scripts.
Allow-list: `boot({ allowInstallScripts: ['esbuild'] })` or `.npmrc` `novanode-allow-scripts=pkg1,pkg2`. Note that for packages like `esbuild` the postinstall only downloads native binaries, which we replace anyway — so the allow-list is rarely needed.

## 9. WASM companion seeding (`WasmCompanionSeeder`)

Runs in state `seeding` after linking. Map (extensible via `boot({ wasmCompanions })`):

| Native package found | Companion installed | Wiring |
|---|---|---|
| `esbuild` | `esbuild-wasm@<same version>` | `esbuild` polyfill loads `esbuild-wasm`'s `esbuild.wasm` |
| `rollup` (v4) | `@rollup/browser@<same version>` | `rollup` polyfill uses it |
| `rolldown` / `@rolldown/binding-*` | `@rolldown/binding-wasm32-wasi@<same version>` | loaded through WASI host (13) |
| `lightningcss` | `lightningcss-wasm@<same version>` | polyfill |
| `@tailwindcss/oxide` | `@tailwindcss/oxide-wasm32-wasi@<same version>` | napi-rs WASI loader (13) |
| `@parcel/watcher` | none (shim over `fs.watch`) | package polyfill |
| `sharp`, `bcrypt`, `better-sqlite3`, `canvas` | none | `ERR_NATIVE_ADDON` hint: `sharp` → use `@jsquash/*`; `bcrypt` → `bcryptjs`; `better-sqlite3` → `node:sqlite` (P2) |

Companions are fetched from the registry like any package (integrity-verified). For large `.wasm` files the compiled
`WebAssembly.Module` is cached in `WasmModuleCache` keyed by `integrity`. `wasmCdnUrl` (e.g. jsDelivr or self-hosted) is a
fallback only when the registry is unreachable.

## 10. Install job state machine
`queued → resolving → fetching → extracting → linking → seeding → done`; `failed`; `cancelled`.
Progress payload:
```ts
interface InstallProgress {
  jobId: string; status: InstallStatus;
  resolved: number; total: number;      // packages
  fetched: number; fromCache: number;
  bytes: number;                        // downloaded bytes
  current?: string;                     // package being processed
}
```
Only one job runs at a time; later `npm install` calls queue (`queued`) and print `waiting for another install…`.
`Ctrl-C` → `cancelled`: in-flight fetches aborted (`AbortController`), already-applied files remain but lockfile is not written; the next install repairs the tree.

## 11. CLI surface (`npm-cli.ts`)

| Command | Behaviour |
|---|---|
| `npm install` / `npm i` / `npm ci` | install from package.json/lockfile (`ci` requires lockfile and wipes `node_modules`) |
| `npm install <pkg…> [-D\|--save-dev] [-E\|--save-exact] [-O] [--no-save]` | add + install, update package.json (preserving key order and indentation) |
| `npm uninstall <pkg…>` | remove + prune |
| `npm run <script> [-- args]` | runs `scripts[name]` via `sh -c` with `PATH` prefixed by `node_modules/.bin`, env `npm_lifecycle_event`, `npm_package_name`, `npm_package_version`, `npm_config_user_agent='npm/10.9.0 node/v22.12.0 novanode'`; runs `pre<name>`/`post<name>` |
| `npm start` / `npm test` | aliases |
| `npm init -y` | default package.json |
| `npm ls [--depth n]`, `npm view <pkg> [field]`, `npm outdated`, `npm cache clean` | P1 |
| `npx <bin> [args]` | local `.bin` first; else temporary install into `/tmp/npx/<hash>` then run |
| `pnpm`, `yarn`, `bun` | print a hint: "NovaNode ships npm only; run `npm …` instead" (P2: thin aliases) |

Output mimics npm 10: `added 118 packages, and audited 119 packages in 2s` (no real audit: print `found 0 vulnerabilities` **only** if an audit actually ran; otherwise omit the audit line).

## 12. Performance targets
| Scenario | Target |
|---|---|
| React + Vite + Tailwind template, cold, 20 Mbps | ≤ 15 s |
| same, warm (tarball cache, lockfile mode) | ≤ 1.5 s |
| `node_modules` file count for template | ~3–5k files; extraction ≤ 600 ms warm |

## 13. Tests
Semver resolution fixtures (ranges, prerelease, tags, aliases); hoisting golden trees vs real npm output for 20 sample
projects (generated in CI with real npm, compared structurally); tar edge cases (PAX long names, symlinks, `..`
attack); integrity mismatch; offline install from cache; concurrent install queueing; react/react-dom conflict.
