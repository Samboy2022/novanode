# Pinned versions

Checked **2026-12-08** with `npm view` against registry.npmjs.org (BUILD-PLAN P0.T3). Re-check before every
template upgrade and at the start of Phases 8, 10, 11 and 14.

**Pinning policy.** Stay on the **major the specs target** (latest patch within it) unless an ADR approves a
newer major. Exact versions are written into `package-lock.json` when Phase 1 (S1.1) creates `package.json`.
Where a newer major exists, it is listed under "Latest seen" so the drift stays visible. See §19 of `BUILD-PLAN.md`
for the open question about adopting them.

## 1. Local toolchain (06 §1)

| Tool | Version found | Required | OK |
|---|---|---|---|
| Node.js | v22.23.2 | 22 or 24 LTS | ✅ |
| npm | 12.2.1 | 10+ | ✅ |
| Git | 2.54.0 | latest | ✅ |
| Git LFS | 3.8.1 (installed via Homebrew 2026-12-08) | latest | ✅ |
| mkcert | v1.4.4 (installed via Homebrew 2026-12-08) | latest | ✅ (local CA not installed yet: `mkcert -install`, Phase 1 S1.2) |
| Playwright browsers | chromium-1255 present; Firefox and WebKit missing | `npx playwright install --with-deps` | ⏳ Phase 1 (S1.3) |
| GitHub CLI | 2.103.0 | for P0.T2.6 / P0.T5 | ✅ |

## 2. Library dependencies (ship with the SDK / `__worker__.js`)

| Package | Pinned | Latest seen | Checked | Why pinned | Phase |
|---|---|---|---|---|---|
| `acorn` | 8.19.0 | 8.19.0 | 2026-12-08 | ESM→CJS transform parser | 5 |
| `acorn-jsx` | 5.3.2 | 5.3.2 | 2026-12-08 | JSX parse | 5 |
| `acorn-walk` | 8.3.5 | 8.3.5 | 2026-12-08 | scope analysis | 5 |
| `resolve.exports` | 2.0.4 | 2.0.4 | 2026-12-08 | `exports`/`imports` conditions | 5 |
| `pako` | 2.2.0 | 3.0.3 | 2026-12-08 | spec `^2`; sync zlib fallback | 6, 8 |
| `brotli` | 1.3.3 | 2.2.0 | 2026-12-08 | spec `^1`; sync brotli decode | 6 |
| `@noble/hashes` | 1.8.2 | 2.5.0 | 2026-12-08 | spec `^1`; v2 is ESM-only with renamed subpaths, re-evaluate in Phase 6 | 6 |
| `@noble/ciphers` | 1.3.0 | 2.5.0 | 2026-12-08 | spec `^1` | 6 |
| `@noble/curves` | 1.9.7 | 2.5.0 | 2026-12-08 | spec `^1` | 6 (P1) |
| `fflate` | 0.8.4 | 0.8.4 | 2026-12-08 | publish zip | 12 |
| `semver` | 7.8.6 | 7.8.6 | 2026-12-08 | version resolver | 8 |

Peer dependencies (host app supplies):

| Package | Pinned range | Latest seen | Note |
|---|---|---|---|
| `@xterm/xterm` | ^5 (5.5.0) | 6.0.0 | Spec says 5.x. xterm 6 changed its addon and API surface, so it needs an ADR before adoption. |
| `@xterm/addon-fit` | ^0.10 (0.10.0) | 0.11.0 | goes with xterm 5 |
| `@xterm/addon-web-links` | 0.11.x (pairs with xterm 5) | 0.12.0 | verify the peer range in Phase 12 |

## 3. Dev dependencies (build and test the repo)

| Package | Pinned | Latest seen | Note |
|---|---|---|---|
| `typescript` | 5.9.3 | 7.0.2 | Spec: TypeScript 5.x. TS 7 is the native (Go) compiler, and moving to it needs an ADR. |
| `vite` (library build) | 8.4.2 | 8.4.2 | spec `^8` |
| `vitest` | 4.1.12 | 5.1.2 | spec: Vitest 4 |
| `@vitest/browser` + `@vitest/browser-playwright` | 4.1.12 | 5.1.2 | Vitest 4 split the Playwright provider into its own package |
| `playwright` / `@playwright/test` | 1.65.2 | 1.65.2 | |
| `eslint` | 9.39.5 | 10.16.0 | spec `^9` |
| `eslint-plugin-boundaries` | **7.4.5** | 7.4.5 | Raised from the spec's `^5` in S1.1 (2026-12-08): 5.x pulls in a vulnerable `handlebars` through `@boundaries/elements` (1 critical, 2 high in `npm audit`). v7 uses `boundaries/dependencies` policies and `boundaries/files` categories. |
| `typescript-eslint` | 8.75.0 | 8.75.0 | |
| `@eslint/js` | 9.39.5 | — | matches ESLint 9 |
| `eslint-plugin-import-x` | 4.19.0 | 4.19.0 | `no-default-export`, `no-cycle` (NFR-10) |
| `eslint-import-resolver-node` | 0.3.9 | 0.4.0 | resolver used by boundaries / import-x |
| `globals` | 17.15.0 | 17.15.0 | |
| `@types/node` | 22.20.7 | — | Node 22 types; **only** for `tests/`, `scripts/`, configs (`tsconfig.node.json`), never `src/` |
| `@vitest/coverage-v8` | 4.1.12 | 5.1.2 | coverage (P1.T3.6) |
| `@size-limit/file` | 11.2.0 | 14.3.0 | measures built files as they are (no re-bundling) |
| `tsx` | 4.23.15 | 4.23.15 | `gen:guards` |
| `size-limit` + `@size-limit/preset-small-lib` | 11.2.0 | 14.3.0 | spec `^11` |
| `@changesets/cli` | 2.31.1 | 3.1.0 | spec `^2` |

## 4. Guest toolchain (installed *into guest projects* by the in-browser npm; not library deps)

| Package | Pinned for template | Latest seen | Note | Phase |
|---|---|---|---|---|
| `vite` (Vite 7 path) | 7.3.8 | 7.3.8 | P0 / M5 template | 11 |
| `vite` (Vite 8 path) | 8.4.2 | 8.4.2 | P1 / M7 | 14 |
| `rolldown` / `@rolldown/binding-wasm32-wasi` | 1.4.0 | 1.4.0 | must equal the version Vite 8 depends on | 10, 14 |
| `@napi-rs/wasm-runtime` | 1.3.0 | 1.3.0 | comes in via the companion's deps | 10 |
| `esbuild-wasm` | match guest `esbuild` exactly (0.28.2 current) | 0.28.2 | companion version = native package version (12 §9) | 10 |
| `@rollup/browser` | match guest `rollup` exactly (4.70.1 current) | 4.70.1 | same rule | 10 |
| `lightningcss-wasm` | match guest `lightningcss` exactly (1.33.0 current) | 1.33.0 | same rule | 11 |
| `tailwindcss` / `@tailwindcss/vite` / `@tailwindcss/oxide-wasm32-wasi` | 4.3.5 | 4.3.5 | The **minimum** version with the WebContainers WASI fixes is not confirmed yet. Find it in the Tailwind changelog during S9.5 and record it here. | 11 |
| `react` / `react-dom` | 19.3.1 (exact, identical, business rule 02 §7.4) | 19.3.1 | | 11 |
| `@vitejs/plugin-react` | 5.2.0 for Vite 7 | 6.3.1 | 6.x targets Vite 8; check the peer range in Phase 14 | 11, 14 |

## 5. Canonical emulated Node values (10 §3, FR-6.7)

These are the values guest code sees. Every polyfill and test uses them as constants from `src/shared/constants.ts` (Phase 1, S1.4).

```ts
process.version  = 'v22.12.0'
process.versions = { node: '22.12.0', v8: '12.4.254', uv: '1.49.0', modules: '127', novanode: PKG_VERSION }
process.platform = 'linux'
process.arch     = 'x64'
process.execPath = '/usr/local/bin/node'
process.env.NOVANODE = '1'
npm_config_user_agent = 'npm/10.9.0 node/v22.12.0 novanode'
```

`v22.12.0` meets Vite 8's engine floor (Node 20.19+ / 22.12+). It is fixed on purpose, even though the build machine runs v22.23.2.
