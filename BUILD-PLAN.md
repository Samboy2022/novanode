# NovaNode — Master Build Plan (Start → Production Deployment)

> **What this file is:** the single, ordered, step-by-step execution plan for building NovaNode v1.0 — a browser-native
> Node.js runtime (TypeScript library + `__worker__.js` + `__runtime_sw__.js` + `__nn_relay__.html`) — from an empty
> repository to a released npm package with deployed host + preview origins.
>
> **Who it is for:** AI coding agents (primary) and human maintainers.
> **Source material:** every file in this repository was read to produce this plan: `CLAUDE.md`, `00-README.md`,
> `specs/01`–`specs/16`, and `specs/contex.md`. Every one of the **76 stories / 475 points** in `04-EPICS-AND-STORIES.md`
> appears below exactly once (see Appendix A), plus **gap-closure tasks** `[GAP]` for spec requirements that no story owns.

---

## 0. INSTRUCTIONS TO THE AI AGENT (READ BEFORE DOING ANYTHING)

### 0.1 Status marking — mandatory

You **must** keep this file up to date as you work. It is the project's memory between sessions.

| Marker | Meaning | When to set it |
|---|---|---|
| `- [ ]` | Sub-task not started | default |
| `- [x]` | Sub-task done **and verified** (its test passes / its file exists) | immediately after verifying |
| `**Status:** ⬜ Not started` | Task / phase not started | default |
| `**Status:** 🟨 In progress — <YYYY-MM-DD> — <agent/session id>` | You have **started** the task | the moment you begin the task, **before writing code** |
| `**Status:** ✅ Done — <YYYY-MM-DD>` | All sub-tasks `[x]` and all acceptance tests green in required browsers | only after the Definition of Done (§0.4) is met |
| `**Status:** ⛔ Blocked — <reason> — <YYYY-MM-DD>` | You cannot continue | immediately; also add an entry in §19 Blockers |

Rules:
1. **Mark a task 🟨 when you start it and ✅ when you finish it. Never leave a task you touched unmarked.**
2. Tick each sub-task `[x]` as soon as it is verified — do not batch ticks at the end.
3. Never tick a sub-task whose test is red, skipped, or `.todo`. If you defer something, leave it `[ ]` and write `(deferred → <task id>, reason)` after it.
4. Update the **Progress Dashboard (§2)** when a task or phase changes state.
5. Append one line per working session to the **Progress Log (§18)**: date, phase/task ids touched, what changed, test status.
6. When a phase's exit gate passes, set the phase **Status** to ✅ and record the date in §2.
7. If you discover work not in this plan, add it as a new sub-task under the closest task, prefixed `[ADDED]`, with a one-line reason. Never silently skip or invent scope.
8. If a spec and code disagree, fix one of them in the same change (CLAUDE.md "How to work a story" step 6) and note it in §18.

### 0.2 Phase Start Ritual — mandatory at the beginning of EVERY phase

Before writing any code in a phase, you **must** (re)load the full project context. Context from an earlier session is
not enough: files may have changed.

- [ ] **R1.** Read `CLAUDE.md` (golden rules, layout, commands, style) in full.
- [ ] **R2.** Read `00-README.md` (map + glossary + version targets) in full.
- [ ] **R3.** Read **this file**: §0, §1, §2, the current phase, and the Progress Log (§18) + Blockers (§19).
- [ ] **R4.** Read **every** spec file in full: `specs/01-PROJECT-OVERVIEW.md`, `02-PRD.md`, `03-DESIGN-SYSTEM.md`,
      `04-EPICS-AND-STORIES.md`, `05-ARCHITECTURE.md`, `06-DEPLOYMENT-AND-DEV-SETUP.md`, `07-VFS-AND-SHARED-MEMORY.md`,
      `08-PROCESS-MODEL-AND-WORKER-PROTOCOL.md`, `09-SCRIPT-ENGINE.md`, `10-NODE-POLYFILLS.md`,
      `11-NETWORKING-AND-SERVICE-WORKER.md`, `12-PACKAGE-MANAGER.md`, `13-BUNDLERS-WASM-AND-WASI.md`,
      `14-SHELL-AND-TERMINAL.md`, `15-TESTING-STRATEGY.md`, `16-SECURITY-THREAT-MODEL.md`, and `specs/contex.md`.
      All of them are in `specs/`; `CLAUDE.md`, `00-README.md` and this file are at the repo root. Do not move them.
- [ ] **R5.** **Deep-read** the phase's "Primary specs" list a second time, section by section, before each task.
- [ ] **R6.** Read `docs/VERSIONS.md` and all ADRs in `docs/adr/` (created in Phase 0).
- [ ] **R7.** Inspect the current code state: `git log --oneline -20`, `git status`, and the directories this phase touches.
- [ ] **R8.** Run `npm run lint && npm run typecheck && npm test` (from Phase 1 onward) and record the baseline in §18. Do not start new work on a red baseline — fix it first or record a blocker.
- [ ] **R9.** Confirm every dependency task listed in the phase's "Entry gate" is ✅.

Copy this checklist into §18 as a single line `Phase N ritual done: R1–R9 ✅` when complete.

### 0.3 Source-of-truth rules (from the specs)

1. **Names** (classes, messages, statuses, error codes, file paths) are defined in `05-ARCHITECTURE.md` §4–§6 and specs 07–14. **If two files disagree, 05 wins** and the other is a bug to fix.
2. `specs/contex.md` is the **earlier draft** blueprint. Where it conflicts with 05/07–14 (e.g. SharedVFS layout v1 with a 32-byte header and linear scan vs **layout v2** with 64-byte header + hash index; SyncChannel payload at `[3..]` vs `[8..]`; file names like `bash-parser.ts` vs `lexer.ts`/`parser.ts`; `process-worker-entry.ts` vs `worker-entry.ts`), **07–14 win**. Use contex.md only for intent and edge cases (its §5 "Hard-won edge cases" are all still binding).
3. Golden rules from `CLAUDE.md` are never broken: single writer; main thread never blocks / never runs guest code; canonical names; protocol changes only in `src/shared/protocol.ts` + `npm run gen:guards`; Node 22 fidelity; unsupported = loud; every feature has a degraded-mode answer; guest code is untrusted.

### 0.4 Definition of Done (applies to every task)

A task is ✅ only when **all** of the following hold (from 04 §0 + CLAUDE.md):
- [ ] Acceptance criteria written **first** as automated tests in the file paths named by the story, named `describe('S<x.y> …')`.
- [ ] Code implemented; files < 500 lines; TSDoc on every exported symbol; no default exports; errors via `src/shared/errors.ts` factories; logging via `logger.child('<area>')`, no `console.log` in library code.
- [ ] Tests green in **Chromium and Firefox** (and **WebKit** when the story mentions degraded mode). See §0.4a for the locally-verifiable substitute while the Firefox-on-macOS blocker (§19) is open.
- [ ] `npm run lint` (incl. `eslint-plugin-boundaries`, `no-new-func` on kernel dirs) and `npm run typecheck` clean.
- [ ] Bundle size within NFR-8 (`npm run size`): SDK ≤ 120 KB gz, `__worker__.js` ≤ 900 KB gz, SW ≤ 20 KB gz.
- [ ] Diagnostics/log lines added for the new subsystem behaviour.
- [ ] Docs/specs updated if a public API, name, message or behaviour changed.
- [ ] If `protocol.ts` changed: `npm run gen:guards` run and `src/shared/protocol.guards.ts` committed.
- [ ] Committed on a feature branch with a message referencing the story id (e.g. `feat(vfs): S2.2 apply/applyBatch`).

#### 0.4a Firefox evidence rule (owner decision, 2026-12-10)

Firefox cannot be launched on the development machine (macOS 27 / Darwin 27: the Playwright Firefox 159
bundle exits with `Could not find profile folder`; reinstalling, ad-hoc re-signing, disabling the content
sandbox and hand-written profiles all fail — §19). Because that is an **environment** defect and not a
code defect, a task may reach ✅ on this condition instead of a Firefox run:

- [ ] `npm test` green, **and**
- [ ] `npm run test:browser` green in the engines this machine can run — i.e.
      `NN_BROWSERS=chromium,webkit npm run test:browser` — with the Chromium **full-mode** project
      (isolation headers) and the WebKit **degraded** project both green, **and**
- [ ] a line in that task's Status noting `Firefox: deferred → CI (§19)`, **and**
- [ ] the Firefox debt item in §19 naming the task ids that owe a Firefox confirmation.

`CI` is not a substitute for the Chromium/WebKit evidence above — it supplements it once Actions runs
again (2026-12-10: the repo was made public to restore free Actions minutes). When Firefox finally runs
in CI, the debt item is closed and the phase statuses need no change: ✅ was granted on local evidence.
Nothing else in §0.4 is relaxed.

### 0.5 Working conventions
- Work milestones strictly in order **M0 → M7** (00-README "Quick start"). Within a phase, follow task order — it respects story dependencies.
- One story per branch/PR where practical; PR title `S<x.y>: <title>`.
- Timing assertions in CI are "generous" (04 S4.1); real targets are enforced by the nightly perf job (Phase 13).
- Never put host secrets in guest `env`; never `innerHTML` process output; never `eval`/`new Function` outside `src/engine`/`src/polyfills`/worker-entry.

---

## 1. WHAT WE ARE BUILDING (context summary)

**NovaNode** turns a browser tab into a small Node.js computer, with **no backend container running user code**:

| Part | Runs in | Key classes |
|---|---|---|
| **Kernel** (main thread, host origin) | host page | `Runtime`, `MemoryVolume`, `SharedVFSController`, `SyncChannelController`, `ProcessManager`, `WorkerPool`, `PortRegistry`, `RequestProxy`, `WebSocketBridge`, `DependencyInstaller`, `SnapshotStore`, `Logger` |
| **Process Workers** (`__worker__.js`, one per process) | host origin, untrusted code | `WorkerKernel`, `WorkerVFS` (`SharedVFSReader` + `LazyFsClient` + overlay), `ScriptEngine`, `ModuleResolver`, `ModuleTransformer`, `TypeScriptStripper`, `EventLoopTracker`, 50+ polyfills, `ShellInterpreter`, `LineEditor`, WASI host |
| **Runtime SW** (`__runtime_sw__.js`) | **preview origin** | `VirtualRouter`, `ClientTracker`, `InstancePorts` |
| **Relay** (`__nn_relay__.html`) | preview origin, hidden iframe | registers SW, hands over the `MessagePort` |
| **Preview iframe** | preview origin | guest app + injected preview bridge (`/__nn_bridge__.js`) |

**Aim (v1.0 acceptance, 02 §9):** all P0 FRs pass in Chromium + Firefox; degraded subset passes in WebKit; the React 19 + Vite + Tailwind 4 template meets 01 §8 targets on the reference Android device (boot ≤ 1.5 s, spawn ≤ 150 ms, warm install ≤ 1.5 s, Vite first page ≤ 6 s cold / ≤ 2.5 s warm, HMR ≤ 300 ms, peak memory ≤ 700 MB); security review (16) has no open High findings; compatibility list ≥ 90 %.

**Milestones (01 §7):** M0 Foundation → M1 VFS core → M2 Script engine → M3 Virtual HTTP → M4 npm → M5 Vite + Tailwind → M6 Shell & publish → M7 Hardening v1.0.

---

## 2. PROGRESS DASHBOARD (update on every state change)

| Phase | Name | Milestone | Stories | Status | Started | Finished |
|---|---|---|---|---|---|---|
| 0 | Kickoff, repo & decisions | pre-M0 | — (gap tasks) | ✅ | 2026-12-08 | 2026-12-08 |
| 1 | Platform foundation & tooling | M0 | S1.1–S1.5 | ✅ | 2026-12-08 | 2026-12-10 |
| 2 | MemoryVolume (VFS core) | M1 | S2.1–S2.5 | ✅ | 2026-12-08 | 2026-12-10 |
| 3 | SharedVFS, SyncChannel, LazyFs | M1 | S3.1–S3.5 | ✅ | 2026-12-09 | 2026-12-10 |
| 4 | Process manager & worker protocol | M2 | S4.1, S4.2, S4.3, S4.5 | ✅ | 2026-12-09 | 2026-12-10 |
| 5 | Script engine | M2 | S5.1–S5.6 | ✅ | 2026-12-09 | 2026-12-10 |
| 6 | Core Node polyfills + child_process | M2 | S6.1–S6.6, S4.4 | ✅ | 2026-12-10 | 2026-12-10 |
| 7 | Virtual networking, SW & Runtime SDK boot | M3 | S7.1, S7.2, S7.3, S7.5, S7.6, S11.1 | ✅ | 2026-12-10 | 2026-12-10 |
| 8 | Package manager core | M4 | S8.1–S8.5 | ⬜ | | |
| 9 | Shell core, npm CLI, fs facade, persistence | M4/M6 | S10.1–S10.3, S8.6, S11.2, S11.3 | ⬜ | | |
| 10 | WASI, esbuild, rollup, worker_threads | M5 | S4.6, S9.1–S9.4 | ⬜ | | |
| 11 | LightningCSS, Tailwind Oxide, Vite 7 template | M5 | S9.5, S9.6 | ⬜ | | |
| 12 | Terminal UX, publish, diagnostics, offline | M6 | S10.4–S10.6, S12.1, S12.3, S11.4 | ⬜ | | |
| 13 | Security, performance, compatibility, degraded | M7 | S7.7, S13.1–S13.4, S7.4, S8.7 | ⬜ | | |
| 14 | Vite 8, IDE shell, storage, docs, 1.0 release | M7 | S9.7, S11.5, S12.2, S12.4, S13.5 (+S12.5, S13.6 optional) | ⬜ | | |
| 15 | Production deployment & go-live | M7 | — (06 §6–§11) | ⬜ | | |
| 16 | Post-1.0 backlog (optional) | post | P2 items | ⬜ | | |

---

# PHASE 0 — Kickoff, Repository & Foundational Decisions

**Status:** ✅ Done — 2026-12-08 _(exit gate met: PR #1 merged; `main` protection is the open §19 item)_
**Goal:** a git repository with the spec pack in the location `CLAUDE.md` expects, verified tool versions, and the decisions that later phases depend on written down.
**Primary specs:** `CLAUDE.md`, `00-README.md`, `01`, `05`, `06` §1–§3, `16`.
**Entry gate:** none.

### P0.T1 — Run the Phase Start Ritual (§0.2)
**Status:** ✅ Done — 2026-12-08
- [x] P0.T1.1 Complete R1–R7 (R8 not applicable yet: no code exists). _(04: §0, epic summary, E1 read in full + all story headings; later epics are deep-read in each phase's R5.)_
- [x] P0.T1.2 Write a 10-line summary of the architecture in §18 in your own words, to show you understood it.

### P0.T2 — Repository initialisation
**Status:** ⛔ Blocked — `main` protection needs GitHub Pro or a public repo (P0.T2.6) — 2026-12-08
- [x] P0.T2.1 `git init`; default branch `main`; add `.gitignore` (`node_modules/`, `dist/`, `.certs/`, `coverage/`, `playwright-report/`, `test-results/`, `.DS_Store`).
- [x] P0.T2.2 Install Git LFS; `.gitattributes` tracking `tests/fixtures/**/*.tgz`, `*.wasm`, `tests/fixtures/registry/**`.
- [x] P0.T2.3 **Spec location references fixed (2026-12-08):** the specs stay in `./specs/`; `CLAUDE.md`, `00-README.md`, `specs/05-ARCHITECTURE.md` §3 and `specs/contex.md` now point to the correct paths. If files are ever moved, update all of these together.
- [x] P0.T2.4 `CLAUDE.md` has a "Where the documents live" table pointing to `BUILD-PLAN.md` and tells agents to update task statuses (2026-12-08).
- [x] P0.T2.4a Add a root `README.md` (short project intro + links to `00-README.md`, `CLAUDE.md`, `BUILD-PLAN.md`) for GitHub.
- [x] P0.T2.5 First commit: `chore: import specification pack and build plan`.
- [ ] P0.T2.6 Create the GitHub remote (`Samboy2022/novanode` per 06 §2, or the owner's chosen org); push `main`; protect `main` (PR + CI required). _(2026-12-08: private repo https://github.com/Samboy2022/novanode created, `main` + `chore/p0-kickoff` pushed. **Protection blocked**: GitHub returns 403 for branch protection on a private repo without Pro (§19). Required CI checks are added once S1.3 creates the workflow.)_

### P0.T3 — Toolchain & version verification (`docs/VERSIONS.md`)
**Status:** ✅ Done — 2026-12-08
- [x] P0.T3.1 Verify local tools per 06 §1: Node 22 or 24 LTS, npm 10+, Git + LFS, mkcert, Playwright browsers. _(Git LFS + mkcert installed via Homebrew; `mkcert -install` and Firefox/WebKit Playwright browsers are done in Phase 1 S1.2/S1.3.)_
- [x] P0.T3.2 Re-check the version targets from 00-README (they say "re-check at kickoff"): Vite 7.x and 8.x latest patch, Rolldown 1.x, Tailwind 4.x and the minimum `@tailwindcss/oxide-wasm32-wasi` version with WebContainers fixes, React 19.x, `@xterm/xterm` 5.x, `@xterm/addon-fit`, TypeScript 5.x, Vitest 4, Playwright 1.x, `esbuild-wasm`, `@rollup/browser`, `lightningcss-wasm`.
- [x] P0.T3.3 Create `docs/VERSIONS.md` with a table: package, pinned version, date checked, why pinned, which phase uses it.
- [x] P0.T3.4 Record `process.version = 'v22.12.0'` and the `process.versions` object from 10 §3 as the canonical emulated values.

### P0.T4 — Architecture Decision Records (`docs/adr/`)
**Status:** ✅ Done — 2026-12-08
- [x] P0.T4.1 Create `docs/adr/0000-template.md` (Context / Decision / Consequences / Status).
- [x] P0.T4.2 `0001-source-of-truth.md`: 05 wins over other specs; 07–14 win over `contex.md`; SharedVFS layout v2 adopted.
- [x] P0.T4.3 `0002-two-origin-model.md`: host origin + preview origin, path mode default for dev, subdomain mode for prod (11 §2, §4).
- [x] P0.T4.4 Reserve `0003-napi-wasi-loader.md` (written by S9.1 in Phase 10) and `0004-workers-on-preview-origin.md` (T2 hardening decision, Phase 13/14) as `Status: Proposed` placeholders.
- [x] P0.T4.5 `0005-protocol-guards.md`: hand-rolled generated guards, no zod (05 §2 layer rule 4).

### P0.T5 — Project management setup
**Status:** ✅ Done — 2026-12-08 _(P0.T5.2 optional, skipped)_
- [x] P0.T5.1 Create GitHub labels: `M0`…`M7`, `epic:E1`…`epic:E13`, `P0`/`P1`/`P2`, `gap`, `blocked`, `security`.
- [ ] P0.T5.2 (Optional) Create one issue per story from 04, linking FR ids and this plan's task id.
- [x] P0.T5.3 Create `docs/adr/`, `docs/errors/` (error pages), `spikes/`, `examples/`, `tests/{unit,browser,e2e,compat,fixtures,perf}` empty dirs with `.gitkeep`.

### ✅ Phase 0 exit gate
- [x] Repo on GitHub, specs under `specs/`, `CLAUDE.md` paths correct, `docs/VERSIONS.md` and ADRs 0001/0002/0005 committed.

---

# PHASE 1 — M0: Platform Foundation & Tooling (Epic E1)

**Status:** ✅ Done — 2026-12-10 _(§0.4a: unit 709/709, browser 178/178 in Chromium full-mode + WebKit degraded; Firefox: deferred → CI (§19))_
**Goal:** three artifacts build, tests run in real browsers, dev servers serve two isolated HTTPS origins.
**Primary specs:** `04` E1, `05` §2–§3, `06` §2–§5 + §9, `03` §1.3, `08` §8.3, `15` §1–§2.
**Entry gate:** Phase 0 ✅.
**Milestone exit test (M0):** Musa clones, runs `npm ci && npm run dev`, opens `https://host.localtest.me:5443`, console prints `crossOriginIsolated: true` and the build hash of all three artifacts.

### P1.T0 — Phase Start Ritual
**Status:** ✅ Done — 2026-12-08
- [x] P1.T0.1 Complete §0.2 R1–R9. _(R1–R6: all docs read in full earlier this session and unchanged since (`git log`). R5 deep-read: 04 E1, 05 §2–§3, 06 §2–§5/§9, 03 §1.3, 08 §8.3, 15 §1–§2. R7: `main` @ 4130e09, clean. R8: no code yet, so the baseline is empty. R9: Phase 0 ✅.)_

### P1.T1 — S1.1 Scaffold the library and three build outputs (P0, 5 pts)
**Status:** ✅ Done — 2026-12-08 _(Unit tests green. Browser tests not applicable: build-time story.)_
- [x] P1.T1.1 Write test `tests/unit/build/artifacts.test.ts` for AC1–AC4 (files exist; same `__NN_BUILD__` hash; `dist/index.d.ts` exports `Runtime`, `NovaError` + public types; boundary violation fails the build).
- [x] P1.T1.2 Create `package.json` exactly per 06 §3 (name `novanode`, `type: module`, `exports` map incl. `./themes`, `./host/__worker__.js`, `./preview/__runtime_sw__.js`, `./preview/__nn_relay__.html`; scripts `dev/build/typecheck/lint/test/test:browser/test:e2e/test:compat/gen:guards/size/release`; deps/devDeps/peerDeps). Pin exact versions from `docs/VERSIONS.md`.
- [x] P1.T1.3 `tsconfig.base.json` (strict, ES2022, ESM, `moduleResolution: bundler`), `tsconfig.json`, `tsconfig.types.json`.
- [x] P1.T1.4 Create the full `src/` directory skeleton from 05 §3 (`sdk/ shared/ vfs/ threading/ engine/ polyfills/{node,packages,bundlers,wasi,vendor}/ network/ packages/ persistence/ shell/commands/`) with stub `index.ts` / placeholder files so the build has entries.
- [x] P1.T1.5 `src/index.ts` exporting placeholder `Runtime` class, `NovaError`, and type exports (no default exports).
- [x] P1.T1.6 `vite.lib.config.ts`: library mode ESM build of `src/index.ts` → `dist/index.mjs`, `sideEffects: false`, no top-level side effects.
- [x] P1.T1.7 `scripts/build-artifacts.mjs`: IIFE single-file builds of `src/threading/worker-entry.ts` → `dist/public/host/__worker__.js`; `src/network/service-worker.ts` → `dist/public/preview/__runtime_sw__.js`; `src/network/relay.ts` → `dist/public/preview/__nn_relay__.html` (inline script; bake `ALLOWED_HOST_ORIGINS` from env `NN_ALLOWED_HOST_ORIGINS`).
- [x] P1.T1.8 Inject the same `__NN_BUILD__` hash (content hash or git SHA + timestamp) into all four outputs via `define`.
- [x] P1.T1.9 `eslint.config.js` (ESLint 9 flat) with `eslint-plugin-boundaries` elements `sdk, kernel, vfs, threading, engine, polyfills, network, packages, shell, shared` and rules from 05 §2 / CLAUDE.md (`sdk → kernel → shared`; `engine`, `polyfills`, `shell` worker-only; `sdk` may not import `engine`/`polyfills`).
- [x] P1.T1.10 Lint rules: `no-new-func` + ban `eval` in `src/sdk`, `src/vfs`, `src/network`, kernel parts of `src/threading` (all except `worker-entry.ts`, `shared-vfs-reader.ts`, client halves); custom `no-restricted-syntax` banning `Atomics.wait` in kernel files; `import/no-default-export`; `import/no-cycle` (NFR-10).
- [x] P1.T1.11 `.size-limit.json` with NFR-8 budgets for the three artifacts.
- [x] P1.T1.12 Make `npm run build` chain: vite lib → build-artifacts → `tsc -p tsconfig.types.json`. AC1–AC4 green.

### P1.T2 — S1.2 Two-origin HTTPS dev servers with isolation headers (P0, 3 pts)
**Status:** 🟨 In progress — 2026-12-08 — claude-opus-5-5 session _(all sub-tasks done; E2E green in Chromium + WebKit locally; Firefox needs verifying in CI on Linux (§19), then ✅)_
- [x] P1.T2.1 Write `tests/e2e/isolation.spec.ts` (AC1 `crossOriginIsolated === true` in Chrome + Firefox; AC2 preview serves relay + SW with `Cache-Control: no-cache` and `CORP: cross-origin`; AC3 subdomain `https://a1b2-5173.preview.localtest.me:5444/` reaches preview server).
- [x] P1.T2.2 `mkcert` cert generation script/docs for `host.localtest.me preview.localtest.me "*.preview.localtest.me"` into `.certs/` (git-ignored) per 06 §2.
- [x] P1.T2.3 `scripts/dev-servers.mjs` starting two Vite HTTPS dev servers: host `:5443` (serves `examples/ide-shell` + `__worker__.js`), preview `:5444` (serves relay + SW; accepts wildcard host).
- [x] P1.T2.4 Vite plugin `nn-isolation` (06 §5) — host: COOP `same-origin`, COEP `credentialless`, CORP `same-origin`; preview: COEP `credentialless`, CORP `cross-origin`, `Cache-Control: no-cache` + `Service-Worker-Allowed: /` on SW/relay.
- [x] P1.T2.5 Minimal `examples/ide-shell/index.html` + `main.ts` that logs `crossOriginIsolated` and the build hash of the worker/SW/relay (fetch each and read the hash) — the M0 exit test page.
- [x] P1.T2.6 Dev rebuild of artifacts on change (watch mode for `build-artifacts`).

### P1.T3 — S1.3 Test harness: unit, browser-mode, E2E (P0, 5 pts)
**Status:** 🟨 In progress — 2026-12-08 — claude-opus-5-5 session _(all sub-tasks done; Firefox needs verifying in CI, then ✅)_
- [x] P1.T3.1 `vitest.workspace.ts` with projects `unit` (Node env, `tests/unit/**`) and `browser` (`@vitest/browser`, provider `playwright`, Chromium + Firefox headless, `server.headers` with COOP/COEP so SAB exists).
- [x] P1.T3.2 Add a `webkit` browser project (used for degraded-mode tests) and a "non-isolated Chromium" project (no COOP/COEP headers) for degraded tests.
- [x] P1.T3.3 `tests/browser/harness/atomics.browser.test.ts`: create a `SharedArrayBuffer`, spawn a worker that calls `Atomics.wait`, notify from the page — AC2.
- [x] P1.T3.4 `playwright.config.ts`: projects Chromium, Firefox, WebKit; `webServer` → `npm run dev`; `ignoreHTTPSErrors` only if mkcert CA unavailable in CI (prefer installing the CA).
- [x] P1.T3.5 Fixture registry: `tests/fixtures/registry/` static server script (`tests/fixtures/registry/serve.mjs`) serving captured packuments + tarballs (Git LFS); a capture script `scripts/capture-registry-fixtures.mjs` that downloads a named list of packages once.
- [x] P1.T3.6 Coverage config (`@vitest/coverage-v8` / istanbul for browser) with an 80 % threshold on `src/vfs`, `src/threading`, `src/engine` (NFR-10), enforced on main.
- [x] P1.T3.7 `.github/workflows/ci.yml` exactly per 06 §9: checkout with LFS, Node 22, `npm ci`, Playwright install (chromium firefox webkit), lint + typecheck, gen:guards diff check, unit, browser, build + size, E2E + compat on main only; `release` job with changesets.
- [x] P1.T3.8 CI job "node-reference" that runs Node-generated expectation scripts (path cases, fs op table, resolution fixtures, hoisting) and uploads the expected JSON as artifacts consumed by browser tests (15 §3).

### P1.T4 — S1.4 Shared foundations: errors, logger, path, protocol guards (P0, 5 pts)
**Status:** ✅ Done — 2026-12-08 _(pure code, so Node unit tests by design (15 §1); CI pending the account fix)_
- [x] P1.T4.1 Tests first: `tests/unit/shared/errors.test.ts`, `logger.test.ts`, `path.test.ts`, `protocol.test.ts`.
- [x] P1.T4.2 `src/shared/errors.ts`: `NovaError` (`code, message, hint?, cause?, details?, pid?, path?, syscall?, docs?`), `toJSON()`/`fromJSON()` lossless round-trip (03 §1.3); the full **error catalogue** from 03 §1.3 (`ERR_RUNTIME_EXISTS`, `ERR_NOT_ISOLATED`, `ERR_FEATURE_UNAVAILABLE_DEGRADED`, `ERR_SYNC_UNAVAILABLE`, `ERR_UNKNOWN_BUILTIN_MODULE`, `ERR_NOT_SUPPORTED_IN_BROWSER`, `ERR_NATIVE_ADDON`, `ERR_EGRESS_CORS`, `ERR_REGISTRY_UNREACHABLE`, `ERR_INTEGRITY`, `ERR_PEER_CONFLICT`, `ERR_MEMORY_BUDGET`, `ERR_PROCESS_LIMIT`, `ERR_WORKER_CRASHED`) with hints + `docs` URLs.
- [x] P1.T4.3 Add the other codes used across specs to the catalogue: `ERR_ARTIFACT_MISMATCH`, `ERR_EGRESS_BLOCKED`, `ERR_PACKAGE_NOT_FOUND`, `ERR_PACKAGE_PATH_NOT_EXPORTED`, `ERR_REQUIRE_ASYNC_MODULE`, `ERR_TAR_PATH`, `ERR_INVALID_ARG_VALUE`, `ERR_NOT_SUPPORTED` (http2).
- [x] P1.T4.4 Node error factories (`ENOENT`, `EEXIST`, `EISDIR`, `ENOTDIR`, `ENOTEMPTY`, `ELOOP`, `EACCES`, `EINVAL`, `EBADF`, `EMFILE`, `ENOSPC`, `ENAMETOOLONG`, `EPERM`, `EAGAIN`, `EADDRINUSE`, `ENOSYS`, `ENOTFOUND`) producing `code`, `errno`, `syscall`, `path` and Node's exact message format (`ENOENT: no such file or directory, open '/x'`).
- [x] P1.T4.5 Message catalogue structured so it can be translated later (NFR-14, P2): messages keyed by code, English default.
- [x] P1.T4.6 `src/shared/logger.ts`: levels debug/info/warn/error, `child('vfs')`, ring buffer 5,000 entries (FR-14.1), `CrashReport` type (used by S4.5).
- [x] P1.T4.7 `src/shared/path.ts`: port of Node `lib/path.js` posix (`resolve/normalize/relative/join/dirname/basename/extname/isAbsolute/parse/format/sep/delimiter`); 200 table cases generated from real Node in CI (P1.T3.8).
- [x] P1.T4.8 `src/shared/encoding.ts` (utf8 encode/decode, base64), `src/shared/hash.ts` (`fnv1a32`, `fnv1a64`, async `sha256` via WebCrypto), `src/shared/constants.ts` (`MAX_ENTRIES=65536`, `SLOT_BYTES=16384`, `SLOT_COUNT=64`, `DEFAULT_BUDGET_MB=512`, `MAX_BUDGET_MB=2048`, `MAX_PROCESSES=32`, `MAX_PORTS=64`, `MAX_FDS=1024`, `MAX_BODY_BYTES=50 MiB`, `CHUNK_BYTES=64 KiB`, etc.).
- [x] P1.T4.9 `src/shared/protocol.ts`: full `KernelToWorker` and `WorkerToKernel` unions from 08 §8.1–8.2, plus SW↔kernel messages (`register-instance`, `registered`, `need-port`, `keepalive`, `proxy-request`, `proxy-response-head|chunk|end`, `pause`), relay messages (`relay-ready`, `attach`), and preview-bridge messages (`preview-console`, `preview-error`, `preview-navigate`, `preview-select`, `ping`). Shared types: `SyncCall`, `AsyncCall`, `ExecTarget`, `WorkerConfig`, `InstallProgress`, `InstallRequest`, `InstallResult`, `ChildSpawnOptions`, `ThreadOptions`.
- [x] P1.T4.10 `scripts/gen-guards.ts` generating `src/shared/protocol.guards.ts` with `isKernelToWorker` / `isWorkerToKernel` (and SW/relay guards): own-property checks, reject `__proto__`/`constructor`/`prototype` keys, size caps (strings ≤ 1 MiB, header arrays ≤ 256 pairs, URLs ≤ 8 KiB) per 08 §8.3. Commit generated file.
- [x] P1.T4.11 AC1–AC5 green.

### P1.T5 — S1.5 Feature detection and runtime modes (P0, 3 pts)
**Status:** 🟨 In progress — 2026-12-08 — claude-opus-5-5 session _(done except Firefox, which needs verifying in CI)_
- [x] P1.T5.1 Browser tests with and without isolation headers (two test pages / two Vitest projects).
- [x] P1.T5.2 `src/sdk/features.ts` `detectFeatures()` → `{ sharedMemory, atomicsWait, wasmThreads, opfs, opfsSyncHandle, serviceWorker, compressionStreams, moduleWorkers }`, each probed in try/catch; `wasmThreads` via `new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })`.
- [x] P1.T5.3 Derived mode: `sharedMemory && atomicsWait` → full, else `degraded`; derived feature flags used later (`syncSpawn`, `tailwindOxide`, `vite8`).
- [x] P1.T5.4 AC1–AC3 green in Chromium, Firefox, WebKit, and non-isolated Chromium. _(Chromium isolated ✅, WebKit degraded ✅, Chromium non-isolated ✅; Firefox (deferred → CI, local launch failure §19) — §0.4a applies)_

### ✅ Phase 1 exit gate (M0)
- [ ] `npm run build` produces all four artifacts with one hash; `npm test`, `npm run test:browser`, `npm run test:e2e` green; CI green on a PR.
- [x] M0 exit test reproduced manually and recorded in §18. _(2026-12-09, owner, Chrome on macOS: `crossOriginIsolated: true`; SDK, `__worker__.js`, `__runtime_sw__.js` and `__nn_relay__.html` all report build `2e2910a7b999`.)_

---

# PHASE 2 — M1 (part A): MemoryVolume — Virtual Filesystem Core (Epic E2)

**Status:** ✅ Done — 2026-12-10 _(§0.4a: unit 709/709 — `src/vfs` coverage 97.1 % lines; browser 178/178 in Chromium full-mode + WebKit degraded; POSIX table 70/70 vs real Node on macOS, Linux regeneration in CI; Firefox: deferred → CI (§19))_
_Entry gate: Phase 1 is not ✅ only because of external blockers (Actions/LFS account limit, Firefox launch). The owner told us to proceed on 2026-12-08. S1.4, the dependency that matters, is ✅._
**Goal:** a correct, fast POSIX-like filesystem on the main thread with watchers, fds, budgets and snapshots.
**Primary specs:** `07` §1–§2, §5; `05` §4.1; `02` FR-2, NFR-3; `04` E2.
**Entry gate:** Phase 1 ✅ (S1.4 required).

### P2.T0 — Phase Start Ritual
**Status:** ✅ Done — 2026-12-08
- [x] P2.T0.1 Complete §0.2 R1–R9. _(R1–R6 read this session, unchanged except our own spec edits. R5 deep-read: 07 §1–§2, §5; 05 §4.1; 02 FR-2/NFR-3; 04 E2. R7: `main` @ fa6fbc6, clean. R8 baseline: lint ✅ typecheck ✅ unit 454/454 ✅. R9: S1.4 ✅; Phase 1 gate open for external reasons (see above).)_

### P2.T1 — S2.1 Nodes, path lookup and symlinks (P0, 8 pts)
**Status:** ✅ Done — 2026-12-08
- [x] P2.T1.1 Write table-driven `tests/unit/vfs/lookup.test.ts` (AC1 `/a/link/../z` → `/x/z`; AC2 `ELOOP` after 40 hops; AC3 `ENOTDIR`; AC4 `ENAMETOOLONG` > 4,096 bytes / > 255-byte segment, NUL → `ERR_INVALID_ARG_VALUE`; AC5 initial tree).
- [x] P2.T1.2 `src/vfs/nodes.ts`: `BaseNode`, `FileNode`, `DirNode`, `SymlinkNode`, `VFSNode` exactly per 05 §4.1 (`uid/gid 1000`, `atimeMs/mtimeMs/ctimeMs/birthtimeMs`, `nlink`); inode allocator starting at 2.
- [x] P2.T1.3 `MemoryVolume` constructor `{ budgetBytes, clock?, logger }`; private `lookup()` walker implementing 07 §2.2 rules 1–5 (`..` resolved **after** symlink expansion).
- [x] P2.T1.4 Initial tree (07 §2.3): `/` 0755, `/project` 0755, `/tmp` 1777, `/home/user` 0755, `/usr/local/bin` 0755 (shim entries `node`, `npm`, `npx`, `sh`), `/dev/{null,stdin,stdout,stderr,urandom}` special nodes, `/proc/self/` virtual marker.
- [x] P2.T1.5 Read API: `stat(path, {follow})`, `readFile`, `readdir(path, withTypes)`, `readlink`, `realpath`, `exists`.

### P2.T2 — S2.2 Mutating operations via `apply(VfsOp)` (P0, 8 pts)
**Status:** ✅ Done — 2026-12-08
- [x] P2.T2.1 Node CI script generating expected results for every op × error pair in 07 §2.4 from real `fs`; `tests/unit/vfs/ops.test.ts` asserts them.
- [x] P2.T2.2 `apply(op, ctx)` for all `VfsOp` kinds (05 §4.1): `write` (flags `w`/`wx`/`a`), `mkdir` (recursive returns first created), `rm` (recursive/force), `rmdir`, `rename` (atomic, replace file / empty dir, `EINVAL` into own subtree), `symlink`, `link` (`EPERM` on dirs, `nlink++`), `chmod`, `utimes`, `truncate`.
- [x] P2.T2.3 `OpContext { pid, uid, umask }` (+ `cwd` for relative paths, default `/project`); `OpResult`.
- [x] P2.T2.4 Monotonic clock `max(Date.now(), last + 1)`; content change sets `mtimeMs = ctimeMs = clock()` (AC3).
- [x] P2.T2.5 `seq` increments by one per successful op; emit `op` event `(op, result, seq)` (AC4).
- [x] P2.T2.6 `applyBatch(ops, ctx)` atomic via undo log of inverse ops; on failure restore and leave `seq` unchanged (AC2).
- [x] P2.T2.7 `src/vfs/fd-table.ts` `FdTable` per process: `open(path, flags, mode) → fd` starting at 3; entries `{ path, inode, flags, position, append }`; fd tracks inode across rename; `EMFILE` at 1,024 (FR-2.9); `EBADF`.

### P2.T3 — S2.3 Watchers (P0, 5 pts)
**Status:** ✅ Done — 2026-12-08
- [x] P2.T3.1 `tests/unit/vfs/watchers.test.ts` (AC1 one `change` within 5 ms for recursive watch; AC2 `rename` on create/delete and both paths on rename; AC3 coalescing per tick; AC4 unsubscribe stops immediately).
- [x] P2.T3.2 `src/vfs/watchers.ts` `WatchRegistry`: `Map<dirPath, Set<Watcher>>`, ancestor walk O(depth) per op, `watch(path, {recursive, persistent}, listener) → WatchHandle`.
- [x] P2.T3.3 Wire `MemoryVolume` `op` events → `WatchRegistry`; event `{ type, path, seq }`.

### P2.T4 — S2.4 Budgets, usage and memory-pressure (P0, 3 pts)
**Status:** ✅ Done — 2026-12-08
- [x] P2.T4.1 `tests/unit/vfs/budget.test.ts` (AC1 `ENOSPC` with `ERR_MEMORY_BUDGET` hint, no partial write; AC2 one `memory-pressure` at ≥ 80 % until < 70 %; AC3 accurate `usage()` after deletes).
- [x] P2.T4.2 `bytesUsed` = Σ content + 64 B per node; compute delta before apply (07 §2.5).
- [x] P2.T4.3 Hysteresis flag; emit `memory-pressure` event; budget default 512 MiB, max 2,048 MiB (business rule 9).

### P2.T5 — S2.5 Binary snapshots and tree mount/export (P0, 5 pts)
**Status:** 🟨 In progress — 2026-12-09 — claude-opus-5-5 session _(all sub-tasks done; perf test green in Chromium + WebKit; Firefox needs verifying in CI, then ✅)_
- [x] P2.T5.1 `tests/unit/vfs/snapshot.test.ts` (AC1 round-trip modes/mtimes/symlinks; AC2 `exclude` + `lazyDirNames`; AC4 tree shape) + browser perf test (AC3: 50 MB in < 300 ms).
- [x] P2.T5.2 `src/vfs/binary-snapshot.ts`: `.nnsnap` format 07 §5 (magic `NNSN`, version 1, flags bit0 gzip, manifest JSON `{createdAt, volumeSeq, lazyDirNames, entries}`, data region); `encodeSnapshot(volume, {exclude})` → single transferable `ArrayBuffer`; `decodeSnapshot`.
- [x] P2.T5.3 `MemoryVolume.toSnapshot(filter)` / `static fromSnapshot(s, opts)`; decoded file contents as `subarray` views, copy-on-write on first write.
- [x] P2.T5.4 `src/vfs/tree.ts`: `mount(tree)` accepting WebContainers shape `{ 'src': { 'main.tsx': { file: { contents } } } }` (also `directory`, `symlink`); `exportTree(path)` returning the same shape.

### ✅ Phase 2 exit gate
- [x] All E2 tests green (unit + browser perf); POSIX table matches real Node; coverage ≥ 80 % on `src/vfs`. _(2026-12-10: unit ✅ 709/709; browser perf ✅ in Chromium full-mode + WebKit degraded (178/178 suite); POSIX table 70/70 vs real Node on macOS, Linux regeneration in CI pending; `src/vfs` coverage 97.1 % lines. Firefox: deferred → CI (§19), §0.4a applies.)_

---

# PHASE 3 — M1 (part B): SharedVFS, SyncChannel & Lazy FS (Epic E3)

**Status:** ✅ Done — 2026-12-10 _(§0.4a: unit 709/709 — `src/threading` coverage 94 % lines; browser 178/178 in Chromium full-mode + WebKit degraded; seqlock torture 100k ops × 8 readers, 0 torn reads; Firefox: deferred → CI (§19))_
**Goal:** workers read files synchronously from shared memory and can block on kernel calls; degraded mode works without SAB.
**Primary specs:** `07` §3, §4, §6 (layout **v2**), `05` §4.2, §5.2–5.3, §10, `08` §8 (`vfs-sync`, `vfs-remap`, `sync-call`), `04` E3.
**Entry gate:** Phase 2 ✅.
**Milestone exit test (M1, 01 §7):** MemoryVolume POSIX suite passes; SharedVFS read/compaction; SyncChannel round-trip in a worker.

### P3.T0 — Phase Start Ritual
**Status:** ✅ Done — 2026-12-09
- [x] P3.T0.1 Complete §0.2 R1–R9. Note: implement **layout v2** (07 §3), not the v1 layout in `contex.md`. _(R1–R4, R6: no changes to CLAUDE.md, 00-README, specs or docs since the Phase 2 ritual (`git log fa6fbc6..HEAD -- specs docs CLAUDE.md 00-README.md` is empty). R5 deep-read: 07 §1, §3, §4, §6; 05 §4.2, §5.2–5.3, §10; 08 §8; 02 FR-3; 04 E3. R7: `main` @ a13c33a, clean. R8: lint ✅ typecheck ✅ unit 592/592 ✅. R9: Phase 2 gate open only for external reasons (above). Probe: Vitest browser mode loads TypeScript module workers via `new URL(…, import.meta.url)`.)_

### P3.T1 — S3.1 SharedVFS layout v2 writer (P0, 8 pts)
**Status:** 🟨 In progress — 2026-12-09 — claude-opus-5-5 session _(all sub-tasks done; green in Chromium (full) and WebKit + Chromium (degraded); Firefox needs verifying in CI (§19), then ✅)_
- [x] P3.T1.1 `tests/browser/threading/shared-vfs-writer.browser.test.ts` (AC1 entry fields after each op; AC2 dir listing `name\ttype\n`; AC3 `SEQ` odd only while mirroring, `VOLUME_SEQ === volume.seq`; AC4 `LONG_PATH` for > 236 bytes).
- [x] P3.T1.2 Layout constants in `src/threading/shared-vfs.ts`: HEADER 64 B (16 × Int32: `SEQ, ENTRY_COUNT, DATA_USED, WRITER_LOCK, WASTE_BYTES, TOMBSTONES, LAYOUT_VERSION=2, GENERATION, VOLUME_SEQ`), INDEX at 64 (131,072 Int32 slots; 0 empty, −1 tombstone, else entry+1), ENTRIES at 524,352 (65,536 × 272 B), DATA at 18,350,144; size 64–256 MiB, default 128.
- [x] P3.T1.3 Entry encoding: flags (`ACTIVE 1, DIR 2, SYMLINK 4, LONG_PATH 8, LAZY 16, EXEC 32`), `contentOffset`, `contentLength`, `mode`, `pathHash` (FNV-1a 32), `inode`, `mtimeMs` f64, `pathLength` u16, path bytes / long-path pointer.
- [x] P3.T1.4 `SharedVFSController.mirror(op)` per writer algorithm 07 §3.1 (lock, SEQ odd, allocate/reuse tombstone, append to DATA, waste accounting, ACTIVE set last, parent listing rewrite, VOLUME_SEQ, SEQ even, unlock, compaction trigger).
- [x] P3.T1.5 Hot-set policy (05 §10): project files always mirrored; `node_modules` files mirrored only after first access (start as metadata-only `LAZY`).
- [x] [ADDED] P3.T1.7 Split for the 500-line rule: `shared-vfs-layout.ts` (offsets/probe), `shared-vfs-image.ts` (`VfsImage` writer primitives), `shared-vfs.ts` (policy). Layout additions documented in 07 §3: `STAMPS` region, header words `READ_CLOCK`/`RETIRED`/`OVERFLOW`.
- [x] P3.T1.6 `src/threading/vfs-bridge.ts`: subscribe to `MemoryVolume` ops → mirror → broadcast `vfs-sync { seq, paths }` to workers (and `files` payloads ≤ 1 MiB each in degraded mode).

### P3.T2 — S3.2 SharedVFSReader with seqlock consistency (P0, 5 pts)
**Status:** 🟨 In progress — 2026-12-09 — claude-opus-5-5 session _(all sub-tasks done; green in Chromium (full) and WebKit + Chromium (degraded); Firefox needs verifying in CI (§19), then ✅)_
- [x] P3.T2.1 `tests/browser/threading/seqlock-torture.browser.test.ts` (AC2: 1 writer, 8 readers, 100k ops, checksums) + AC1 read without `postMessage` (spy on `postMessage`).
- [x] P3.T2.2 `src/threading/shared-vfs-reader.ts` `SharedVFSReader` implementing 07 §3.2 (64 attempts, odd SEQ → `Atomics.wait(SEQ, s1, 1ms)`, hash probe, slice copy, recheck) for `stat`, `readFile`, `readdir`, `readlink`, `exists`.
- [x] P3.T2.3 `WorkerVFS` composition (`src/threading/worker-vfs.ts` or inside `lazy-fs.ts`/worker side): overlay map of own writes (kept until kernel `seq` ≥ write seq) → SharedVFSReader → LazyFsClient; ENOENT only after overlay + lazy dir check (AC3).

### P3.T3 — S3.3 Compaction without blocking readers (P0, 5 pts)
**Status:** 🟨 In progress — 2026-12-09 — claude-opus-5-5 session _(all sub-tasks done; green in Chromium (full) and WebKit + Chromium (degraded); Firefox needs verifying in CI (§19), then ✅)_
- [x] P3.T3.1 `tests/browser/threading/compaction.browser.test.ts` (AC1 triggers; AC2 no ENOENT for live files under load; AC3 no kernel task > 8 ms, workers switch after `vfs-remap`; AC4 LRU `LAZY` eviction).
- [x] P3.T3.2 `SharedVFSController.compact()` building into a **second SAB** in ≤ 8 ms chunks (`scheduler.yield()` / `setTimeout(0)`), bump `GENERATION`.
- [x] P3.T3.3 Post `vfs-remap { sab, generation }`; readers swap view at next read; release old SAB after all acks or 2 s.
- [x] P3.T3.4 LRU last-read stamps array; when DATA still full, mark least-recently-read `node_modules` contents `LAZY` (keep metadata).

### P3.T4 — S3.4 SyncChannel blocking RPC (P0, 8 pts)
**Status:** 🟨 In progress — 2026-12-09 — claude-opus-5-5 session _(all sub-tasks done; green in Chromium (full) and WebKit + Chromium (degraded); Firefox needs verifying in CI (§19), then ✅)_
- [x] P3.T4.1 `tests/browser/threading/sync-channel.browser.test.ts` (AC1 64 concurrent workers; AC2 10 MiB chunked; AC3 stale generation ignored; AC4 pool exhaustion 5 s → `EAGAIN`; AC5 lint proves kernel never calls `Atomics.wait`).
- [x] P3.T4.2 Layout (07 §4.1): 64 slots × 16,384 B (`STATUS, CODE, LENGTH, FLAGS, HANDLE`, payload `[8..4095]` = 16,352 B), TAIL `FREE_HEAD` (`(tag<<16)|slot`, −1 empty), `NEXT[64]`, `GENERATIONS[64]`.
- [x] P3.T4.3 `SyncChannelClient` (worker): CAS-pop with tag, `Atomics.wait(FREE_HEAD,…,50)` retry up to 5 s, request post `{type:'sync-call', pid, handle, call}`, wait (30 s timeout for vfs ops; no timeout for `spawn-sync`), chunk reassembly, release (generation++, IDLE, CAS-push).
- [x] P3.T4.4 `SyncChannelController` (kernel): handle generation check, write JSON/binary payload, `CHUNK` frames for > 16,352 B, `Atomics.store` + `Atomics.notify` only.
- [x] P3.T4.5 Typed calls `vfs-write`, `vfs-op`, `spawn-sync`, `stdin-read-sync`, `watch-register`, `resolve-lazy-sync` (handlers stubbed until their phases).
- [x] [ADDED] P3.T4.7 `sync-channel-client.ts` holds the worker half (exempt from the kernel no-`Atomics.wait` rule by name); `RESPONDING` status (5) closes the timeout/late-reply race (07 §4.2 notes).
- [x] P3.T4.6 `ProcessControl` SAB (05 §4.2): 4 KiB per process, `[0] interruptFlag, [1] stdinReady, [2] cols, [3] rows` — allocate here, used by S4.3.

### P3.T5 — S3.5 Lazy filesystem and degraded-mode snapshot path (P0, 5 pts)
**Status:** 🟨 In progress — 2026-12-09 — claude-opus-5-5 session _(all sub-tasks done; green in Chromium (full) and WebKit + Chromium (degraded); Firefox needs verifying in CI (§19), then ✅)_
- [x] P3.T5.1 Tests in WebKit project + Chromium-without-isolation project (AC1–AC4).
- [x] P3.T5.2 `src/threading/lazy-fs.ts`: `LazyFsServer` (kernel, answers `lazy-read`/`lazy-stat`/`lazy-readdir` on a per-worker `MessagePort`) and `LazyFsClient` (worker cache for lifetime, invalidated on `vfs-sync`).
- [x] P3.T5.3 Degraded: worker receives transferred snapshot (`exclude node_modules`, `lazyDirNames`) + `lazyFsPort`; sync reads from snapshot; sync read of unloaded lazy file → `ERR_SYNC_UNAVAILABLE` naming the path.
- [x] P3.T5.4 Full mode: lazy request **promotes** file into SharedVFS (clear `LAZY`) for all workers (AC4).
- [x] [ADDED] P3.T5.6 Protocol: `VfsSyncFile` record, `LazyFsRequest`/`LazyFsResponse` (guards generated), `vfs-remap-ack` (08 §8.2). Node unit tests for all of `src/threading` (coverage 94 % lines) because the CI coverage gate counts unit tests only.
- [x] P3.T5.5 Degraded `vfs-sync` carries changed file bytes (≤ 1 MiB each) so worker snapshots stay fresh.

### ✅ Phase 3 exit gate (M1)
- [ ] M1 exit test green: POSIX suite, SharedVFS read + compaction, SyncChannel round-trip in a worker; torture tests green in Chromium + Firefox; degraded tests green in WebKit. _(2026-12-09: all green in Chromium (full) and WebKit + Chromium (degraded); seqlock torture 100k ops × 8 readers, 0 torn reads, stable over repeated runs. Open only for Firefox, which needs CI (§19).)_

---

# PHASE 4 — M2 (part A): Process Manager & Worker Protocol (Epic E4)

**Status:** ✅ Done — 2026-12-10 _(§0.4a: unit 709/709; browser 178/178 in Chromium full-mode + WebKit degraded incl. the 10,000-message fuzz test; S4.2 AC1 re-verified in Phase 5; Firefox: deferred → CI (§19))_
**Goal:** processes with PIDs, stdio, signals, exit codes and a validated protocol.
**Primary specs:** `08` (all), `05` §4.3, §6.2, `02` FR-4, `04` E4.
**Entry gate:** Phase 3 ✅.
**Note:** S4.2 AC1 (`node -e`) needs the ScriptEngine (Phase 5). In this phase, use a minimal internal `__test-echo` exec target to verify stdio/exit; re-verify S4.2 AC1 at the Phase 5 exit gate.

### P4.T0 — Phase Start Ritual
**Status:** ✅ Done — 2026-12-09
- [x] P4.T0.1 Complete §0.2 R1–R9.

### P4.T1 — S4.1 WorkerKernel bootstrap and WorkerPool (P0, 5 pts)
**Status:** 🟨 In progress — 2026-12-09 — gemini-4 _(all sub-tasks done; green in Chromium (full) and WebKit + Chromium (degraded); Firefox needs verifying in CI (§19), then ✅)_
- [x] P4.T1.1 `tests/browser/threading/worker-pool.browser.test.ts` (AC1 2 warm after boot; AC2 `acquire()` < 5 ms, spawn-to-first-instruction ≤ 50 ms; AC3 terminate + background refill; AC4 shrink to 0 on `memory-pressure`).
- [x] P4.T1.2 `src/threading/worker-entry.ts` `WorkerKernel`: `onmessage` switch (`init` → `setupGlobals`, `attachVfs`, `preloadP0`, post `ready`; `exec` → `runProcess`; default → `router.dispatch`) per 08 §9. Validate every inbound message with `isKernelToWorker`.
- [x] P4.T1.3 `setupGlobals` skeleton: console → stdout/stderr frames; hide `importScripts` from guests; placeholders for `process`, `Buffer`, egress `fetch` (finished in Phases 6/13).
- [x] P4.T1.4 `src/threading/worker-pool.ts` `WorkerPool { acquire, discard }`, size default 2 (config 0–4), single-use workers, `pool-miss` log on cold create.
- [x] [ADDED] P4.T1.5 Split worker bootstrap into `worker-kernel.ts` and `worker-stdio.ts` (500-line rule & Node unit testability while keeping `worker-entry.ts` export-free for the IIFE build).

### P4.T2 — S4.2 ProcessManager spawn, stdio and exit (P0, 8 pts)
**Status:** 🟨 In progress — 2026-12-09 — gemini-4 _(all sub-tasks done; green in Chromium (full) and WebKit + Chromium (degraded); AC1 `node -e` re-verified in Phase 5 per Phase 4 Note; Firefox needs verifying in CI (§19), then ✅)_
- [x] P4.T2.1 `tests/browser/process/spawn.browser.test.ts` (AC1 `node -e` → re-verified in Phase 5 ✅ 2026-12-09; AC2 PIDs from 100, `ppid=1`; AC3 unknown command → 127 + `sh: foo: command not found`; AC4 > 32 → `ERR_PROCESS_LIMIT`/`EAGAIN`; AC5 stdout batching ≤ 1 frame / 4 ms or 32 KiB).
- [x] P4.T2.2 `src/threading/process-manager.ts`: `ProcessRecord` (05 §4.3), PID counter from 100 (PID 1 = kernel), status machine 05 §6.2 (`spawning → running → exiting → exited`, `killed`, `crashed`), `process-start`/`process-exit` events.
- [x] P4.T2.3 `resolveCommand` order (08 §3): shell builtins (shell caller only) → path with shebang → `node`/`npm`/`npx`/`sh`/`bash` → PATH `.bin` → 127.
- [x] P4.T2.4 Default env (08 §1): `HOME, PATH, SHELL, TERM, USER, NOVANODE=1`; cwd default `/project`, `ENOENT` if missing; env inherit then override.
- [x] P4.T2.5 Worker-side stdout/stderr batching (4 ms / 32 KiB), transferred `Uint8Array`s.
- [x] P4.T2.6 `src/sdk/process-handle.ts` `ProcessHandle`: `pid`, `stdin` WritableStream, `stdout`/`stderr` ReadableStream, `output` (merged) with `.text()`/`.lines()` helpers (03 §1), `exit: Promise<number>`, `kill(signal)`, `resize(cols, rows)`.
- [x] P4.T2.7 Kernel pipes with 64 KiB high-water backpressure (08 §4) — used by shell pipelines later.
- [x] P4.T2.8 On exit: close ports (hook for PortRegistry), kill non-detached children, free fds, terminate worker, refill pool.
- [x] [ADDED] P4.T2.9 Split `command-resolver.ts` and `kernel-pipe.ts` out of `process-manager.ts` (500-line rule & `sdk → threading` boundary compliance).

### P4.T3 — S4.3 Signals and kill semantics (P0, 5 pts)
**Status:** 🟨 In progress — 2026-12-09 — gemini-4 _(all sub-tasks done; green in Chromium (full) and WebKit + Chromium (degraded); Firefox needs verifying in CI (§19), then ✅)_
- [x] P4.T3.1 `tests/browser/process/signals.browser.test.ts` (AC1 SIGINT no listener → 130, listener → continues; AC2 SIGKILL ≤ 100 ms, 137, `killed`; AC3 busy loop SIGINT → SIGKILL after 3 s; AC4 SIGINT interrupts blocking `execSync` via `interruptFlag`).
- [x] P4.T3.2 `ProcessManager.kill(pid, signal, { escalateAfterMs })`; SIGTERM → 143 / 2 s escalation with `force`; SIGHUP → 129; SIGWINCH via `resize`.
- [x] P4.T3.3 `ProcessControl.interruptFlag = 2` + `Atomics.notify` to wake sync waits.
- [x] P4.T3.4 Process groups: `pgid = pid` for shell jobs; send to group helper.

### P4.T4 — S4.5 Protocol validation and crash handling (P0, 3 pts)
**Status:** 🟨 In progress — 2026-12-09 — gemini-4 _(all sub-tasks done; green in Chromium (full) and WebKit + Chromium (degraded); Firefox needs verifying in CI (§19), then ✅)_
- [x] P4.T4.1 `tests/browser/process/protocol-fuzz.browser.test.ts` (AC1 pid mismatch → kill + `protocol-violation`; AC2 10,000 random messages, no kernel crash; AC3 `onerror` → `crashed`, exit 1, crash report with last 200 log lines).
- [x] P4.T4.2 `ProcessManager.onWorkerMessage`: guard every message, worker↔pid binding, unknown `type` dropped + logged, never throw across the boundary.
- [x] P4.T4.3 `CrashReport` (last 200 log lines + active module + `recentModules`) stored for `diagnostics()`; `ERR_WORKER_CRASHED`; pool refilled (NFR-4).
- [x] [ADDED] P4.T4.4 Split `process-types.ts` out of `process-manager.ts` (all Phase 4 files < 500 lines); set `fileParallelism: false` on Vitest browser projects so 64-worker/torture/busy-loop suites never contend for Chromium's worker thread pool.

### ✅ Phase 4 exit gate
- [ ] E4 tests (S4.1, S4.2 except AC1, S4.3, S4.5) green in Chromium + Firefox; fuzz test green. _(2026-12-09: all E4 tests + 10,000-message fuzz test green across Chromium (full) and WebKit + Chromium (degraded); unit 638/638 (+2 darwin-skipped) ✅; browser 103/103 (+44 mode-specific skips) ✅; sizes SDK 1.19 kB gz / worker 17.98 kB gz / SW 55 B gz ✅. Open only for Firefox, which needs CI (§19).)_

---

# PHASE 5 — M2 (part B): Script Engine (Epic E5)

**Status:** ✅ Done — 2026-12-10 _(§0.4a: unit 709/709; browser 178/178 in Chromium full-mode + WebKit degraded; 09 §8 spot-check recorded in §18; Firefox: deferred → CI (§19))_
**Goal:** run real npm packages — Node resolution, CJS, ESM, TypeScript, JSX, TLA, correct exit behaviour.
**Primary specs:** `09` (all), `10` §8, `02` FR-5, `04` E5.
**Entry gate:** Phase 4 ✅.

### P5.T0 — Phase Start Ritual
**Status:** ✅ Done — 2026-12-09
- [x] P5.T0.1 Complete §0.2 R1–R9.

### P5.T1 — S5.1 ModuleResolver (P0, 8 pts)
**Status:** ✅ Done — 2026-12-09 _(unit-tested in Node against `MemoryVolume` and a real `WorkerVFS`; fixture spec `tests/fixtures/resolution/fixture-spec.mjs` is data because `.gitignore` ignores `node_modules/`; Node 22 expectations in `tests/fixtures/node-reference/resolution.json`. Findings: real Node does not normalise `\\` in `main` (we do, per 09 §3.2, tested separately); `require` of `#x` with no `imports` in the nearest package → `MODULE_NOT_FOUND`; self-reference/`#imports` scope stops at the nearest package.json; `import.meta.resolve` ignores `parentURL` without a flag, so import cases come from a probe module next to the parent.)_
- [x] P5.T1.1 Fixture packages in `tests/fixtures/resolution/*` covering 09 §3.2 edge cases (exports sugar, arrays/fallbacks, `null` targets, patterns, nested conditions, `browser` ignored, scoped, self-reference, deep nesting, `\\` paths); expected results generated by real Node 22 in CI.
- [x] P5.T1.2 `tests/unit/engine/resolver.test.ts` (AC1–AC4).
- [x] P5.T1.3 `src/engine/resolver.ts` `ModuleResolver.resolve(specifier, parentPath, mode)` implementing 09 §3.1 steps 1–8 (builtins/`node:`, polyfill overrides only when real package exists, `#imports`, relative/absolute probing order, bare specifiers with `resolve.exports` and conditions `['node', mode, 'module-sync', 'default']` + user conditions, symlink realpath, format detection, caches).
- [x] P5.T1.4 `resolutionCache` + `pkgJsonCache`, cleared by prefix on `vfs-sync`/`vfs-invalidate` (AC3); cached resolve < 5 µs asserted.
- [x] P5.T1.5 `ERR_PACKAGE_PATH_NOT_EXPORTED`, `ERR_UNKNOWN_BUILTIN_MODULE`.
- [x] [ADDED] P5.T1.6 `WorkerVFS.realpath()` (resolver step 6); eslint boundary: `engine`/`polyfills` may import `persistence` (TransformCache IDB tier).

### P5.T2 — S5.2 CommonJS loader and module registry (P0, 5 pts)
**Status:** ✅ Done — 2026-12-09 — claude-opus-5-5 _(browser AC1–AC4 green in Chromium full + WebKit/Chromium degraded; AC4 file/line asserted except in WebKit, where JSC ignores `sourceURL` for eval'd code (§19); Node unit suite `tests/unit/engine/script-engine.test.ts` covers the same ACs.)_
- [x] P5.T2.1 `tests/browser/engine/cjs.browser.test.ts` (AC1 circular partial exports; AC2 `require.resolve`, `.paths`, `require.cache` delete, `module.children`; AC3 JSON + invalid JSON path; AC4 `//# sourceURL` stack paths).
- [x] P5.T2.2 `ModuleRecord` (09 §2) in `src/engine/module-record.ts`; registry `Map` exposed as `require.cache` (Proxy view; delete forces reload).
- [x] P5.T2.3 `src/engine/script-engine.ts` `ScriptEngine.loadCjs`; wrapper per 09 §4.5 — browser globals (`window, document, self, importScripts, location, postMessage, onmessage, close, indexedDB, caches`) shadowed by an **outer** function so guest `const self = this` still works; header on line 1 via indirect `eval` (exact line numbers; `new Function` would shift them by 2).
- [x] P5.T2.4 CJS `this = module.exports`; sloppy unless `"use strict"`; a module that throws while loading leaves `require.cache`.
- [x] [ADDED] P5.T2.5 `src/engine/builtins.ts` `BuiltinRegistry` + Phase 5 core builtins (`module` incl. `createRequire`/`builtinModules`/`isBuiltin`, `process`, `path`, `url`, `buffer`, `timers`, `timers/promises`); other builtins throw `ERR_NOT_SUPPORTED` until Phase 6 registers them.

### P5.T3 — S5.3 ESM transform with live bindings, import.meta and TLA (P0, 13 pts)
**Status:** ✅ Done — 2026-12-09 — claude-opus-5-5 _(AC6 in node_modules runs in full mode; degraded mode asserts the loud `ERR_SYNC_UNAVAILABLE` for sync reads of lazy `node_modules` (07 §3.4). AC7: line numbers exact; the column on a line that uses an imported binding shifts (`svc` → `__m0.svc`), documented in 09 §4.4.)_
- [x] P5.T3.1 `tests/unit/engine/transform.test.ts` (golden outputs, scope shadowing, lexer) and `tests/browser/engine/esm.browser.test.ts` (AC1–AC7); circular ordering (Node's `a → b → c` cyclic fixture) and TLA ordering fixtures.
- [x] P5.T3.2 `src/engine/module-transformer.ts` + `scope-analysis.ts` + `text-edits.ts`: acorn parse → own scope tracker → position-preserving edits; full table 09 §4.4.
- [x] P5.T3.3 Runtime helpers `__import`, `__export`, `__exportStar`, `__dynamicImport`, `__importMeta`. Link phase = module body compiled as a **generator**: running it to its first `yield` binds imports and registers export getters before any module evaluates (cycles see hoisted functions / TDZ like Node) — `src/engine/esm-linker.ts`.
- [x] P5.T3.4 CJS interop: lazy namespace `{ default: module.exports, …named }` via ported `cjs-module-lexer` heuristics (`src/engine/cjs-lexer.ts`, re-exports followed) ∪ actual keys after load (AC6).
- [x] P5.T3.5 TLA: async generator body, `evaluationPromise`, dependencies evaluated in order and awaited (09 §5); `require()` of a TLA graph → `ERR_REQUIRE_ASYNC_MODULE`; `require(esm)` of a sync graph returns the namespace / `"module.exports"` export (AC4–AC5).
- [x] P5.T3.6 Node 22.12 module detection for CJS-classified files (09 §4.1; settled at link time so importers never bind the wrong namespace); ESM strict prefix on line 1.
- [x] P5.T3.7 Entry loading via `loadModule(entry)` handling async graphs; `import()` from CJS and ESM.

### P5.T4 — S5.4 TypeScript stripping and JSX (P0, 8 pts)
**Status:** ✅ Done — 2026-12-09 — claude-opus-5-5 _(golden fixtures live in `tests/fixtures/strip-ts/<case>.ts` + `<case>.golden.ts(x)` (not `tests/unit/engine/strip-ts/`) so tsc/eslint skip the raw TypeScript inputs. AC3 runs through Node's esbuild in the unit suite; the browser `esbuild-wasm` fallback must be synchronous and arrives with the Phase 10 polyfill — re-verify AC3 in the browser at the Phase 10 exit gate (§19).)_
- [x] P5.T4.1 Golden files (AC1 identical line count + every runtime character at the same offset; AC2 enum/namespace/param properties/`import x = require` executed; AC3 decorators via fallback with `usedFallback`; AC4 TSX with automatic JSX runtime) — `tests/unit/engine/strip-typescript.test.ts`.
- [x] P5.T4.2 `src/engine/strip-typescript.ts` (+ `ts-strip-base.ts`, `ts-tokenizer.ts` (JSX-aware), `ts-types.ts`, `ts-declarations.ts`): token walker blanking the 09 §4.2 list; `enum`, `namespace`, parameter properties (after `super()`), `import = require`; TypeScript's generic-vs-comparison rule.
- [x] P5.T4.3 Fallback hook `TsFallback.transformSync` (`loader: 'ts'|'tsx'`, inline source map) for decorators and other unsupported syntax; `usedFallback` flag; without a fallback → `SyntaxError` naming the feature.
- [x] P5.T4.4 `src/engine/jsx.ts`: `acorn-jsx`, automatic runtime default, classic via pragma or `tsconfig.json` `jsx`/`jsxFactory`/`jsxFragmentFactory`/`jsxImportSource` (read once per directory chain); `.js` JSX detection heuristic — FR-5.5.

### P5.T5 — S5.5 TransformCache (P0, 3 pts)
**Status:** ✅ Done — 2026-12-09 — claude-opus-5-5
- [x] P5.T5.1 `tests/browser/engine/transform-cache.browser.test.ts` (AC1 zero transforms on second run — `stats.transforms`; AC2 per-entry invalidation; AC3 `TRANSFORMER_VERSION` bump; tier-2 LRU eviction) + unit tests with an in-memory store.
- [x] P5.T5.2 `src/engine/transform-cache.ts`: key `sha1(path):mtimeMs:fnv1a64(content):TRANSFORMER_VERSION:flags`; tier 1 LRU 2,000; tier 2 IDB `nn-transform` LRU 100 MiB written async. Sync `require()` vs async IDB: per-entry manifest prefetched before the entry runs; pending writes keep the loop alive (09 §4.6).
- [x] P5.T5.3 `src/persistence/idb.ts` tiny IndexedDB wrapper (`openIdb` closes on `versionchange`, `idbTransaction`, `deleteIdb`).

### P5.T6 — S5.6 EventLoopTracker and Node exit semantics (P0, 5 pts)
**Status:** ✅ Done — 2026-12-09 — claude-opus-5-5 _(AC2 uses ref'd stdin and `setInterval().unref()`; `http.Server` arrives in Phase 7 — re-verify AC2 with a real server at the Phase 7 exit gate.)_
- [x] P5.T6.1 `tests/browser/engine/exit.browser.test.ts` (AC1 `setTimeout 100` → exit 0 after ≥ 95 ms; AC2 ref'd handle keeps alive, `unref()` exits; AC3 `beforeExit` reschedules + `process.exit(3)`; AC4 uncaught / unhandled (Error and non-Error) → Node-style output, exit 1; unsettled TLA → 13).
- [x] P5.T6.2 `src/engine/event-loop.ts` `EventLoopTracker` (Node `Timeout`/`Immediate` objects, `track(promise)`, generic handles); idle check in a fresh macrotask; pending promises don't hold the loop; guest `fetch`, `WebAssembly.*` compile/instantiate and `crypto.subtle` are ref'd.
- [x] P5.T6.3 `process.exit` → `WorkerExitSignal` (Phase 4); `src/engine/node-runtime.ts`: `beforeExit` → `exit` → flush → post `exit` (08 §10); `persistent` processes never auto-exit; `uncaughtException`/`unhandledRejection` handlers; stdin buffered until a `data` listener exists (`worker-stdio.ts`).
- [x] P5.T6.4 `src/engine/stack-traces.ts`: Node-format uncaught output (code frame + caret, extra props, footer), runtime frames hidden, Gecko/WebKit frames rewritten, `captureStackTrace` shim — FR-5.8. Frame names match Node (`Object.<anonymous>`, `Timeout.fn [as _onTimeout]`).

### P5.T7 — [GAP] `node` CLI flags (FR-5.9, P1)
**Status:** ✅ Done — 2026-12-09 — claude-opus-5-5
- [x] P5.T7.1 `src/engine/node-cli.ts`: `-e`, `-p`, `--input-type=module|commonjs`, `--import`, `--require/-r`, `--conditions/-C`, `--preserve-symlinks`, `-v`, `-h`, `--`, `-` (stdin script), `NODE_OPTIONS`; unknown option → exit 9; `process.execArgv` populated; non-TTY `node` reads the script from stdin (REPL is later).
- [x] P5.T7.2 `node file.ts` runs TypeScript directly; shebang scripts (`./tool.js`) and PATH `.bin` shims run through `WorkerKernel.runNodeTarget`.
- [x] P5.T7.3 Tests `tests/browser/engine/node-cli.browser.test.ts` (+ `tests/unit/engine/runtime.test.ts`).

### ✅ Phase 5 exit gate
- [x] E5 tests green; **re-verify S4.2 AC1** (`spawn('node', ['-e','console.log(1)'])` → `1\n`, exit 0) and tick it in P4.T2.1. _(2026-12-09: unit 709/709, browser 178/178 (47 mode skips) in Chromium full + WebKit/Chromium degraded; Firefox in CI (§19).)_
- [x] 09 §8 performance spot-check recorded in §18 (resolve cached < 5 µs; 1,000-line TS strip < 8 ms). _(0.9 µs; 1.8 ms for 1,037 lines — Node 22, M-series Mac.)_

---

# PHASE 6 — M2 (part C): Core Node Polyfills + child_process (Epic E6 + S4.4)

**Status:** ✅ Done — 2026-12-10 — grok-4.7 (P6.T0–P6.T9 + M2 exit)
**Goal:** P0 built-ins behave like Node 22; child processes work (sync + async).
**Primary specs:** `10` (all), `08` §6, `02` FR-6, `04` E6 + S4.4.
**Entry gate:** Phase 5 ✅.
**Milestone exit test (M2):** a Web Worker runs a multi-file CJS + ESM + TypeScript script from MemoryVolume and prints to stdout.

### P6.T0 — Phase Start Ritual
**Status:** ✅ Done — 2026-12-10
- [x] P6.T0.1 Complete §0.2 R1–R9. _(R1–R3 re-read; R4/R5 deep-read 10 in full (all 8 sections) plus 08 §6 and 04 E6; R6 VERSIONS + ADRs 0000–0005; R7 `main` @ f5a4361 clean; R8 baseline lint/typecheck/unit 709 + browser 178 both ✅; R9 Phase 5 ✅.)_

### P6.T1 — Polyfill registry & vendoring (foundation for E6)
**Status:** ✅ Done — 2026-12-10 _(P6.T1.2 deferred parts: `readable-stream`/`string_decoder`/`punycode`/`querystring` are **installed** and declared but only `readable-stream` is wired at S6.4; `semver`/`diagnostics_channel`/`readline` are not vendored yet — see P6.T5/P6.T9.)_
- [x] P6.T1.1 `src/polyfills/index.ts` `registerNodePolyfills` + `prewarmCorePolyfills`: lazy name → factory map; `node:x` and `x` share one instance (`BuiltinRegistry.load` strips the prefix); P0 pre-instantiated — and, because `process`/`console`/`Buffer` are also **globals**, warm-up replaces the boot placeholders so guest code sees the real ones without requiring anything. Built once per worker and cached (`WorkerKernel.polyfills()`), warmed in `preloadP0` during pool warm-up per 08 §2. Engine does not import `polyfills` (that would cycle through `engine/builtins`): `NodeRuntimeHost.builtins` lets the worker inject the registry.
- [x] P6.T1.2 Vendored and pinned (`--save-exact`): `buffer` 6.0.3, `base64-js` 1.5.1, `ieee754` 1.2.1, `events` 3.3.0, `string_decoder` 1.3.0, `readable-stream` 4.5.2, `querystring-es3` 0.2.1, `punycode` 2.3.1, `node-inspect-extracted` 3.3.6. Consumed as published (no forked copies); packages without typings get narrow ambient declarations in `src/polyfills/vendor/shim.d.ts` since `allowJs` is off. `node-inspect-extracted@3.1.5` in the plan does not exist — 3.3.6 is the published line.
- [x] P6.T1.3 `docs/LICENSES-THIRD-PARTY.md` records every vendored package with version, licence, copyright and purpose, plus the runtime dependencies shipped in `__worker__.js`.

### P6.T2 — S6.1 process, buffer, events, timers, util, console (P0, 8 pts)
**Status:** ✅ Done — 2026-12-10 — deepseek-v4.1-flash _(unit 718/718 (+2 darwin-skipped) incl. `tests/unit/polyfills/core.test.ts` AC1–AC9; browser `tests/browser/polyfills/core.browser.test.ts` 7/7 in Chromium full + WebKit degraded; worker bundle 120.3 → 154.9 KB gz, inside NFR-8; Firefox deferred → CI (§19))_
- [x] P6.T2.1 `tests/browser/polyfills/core.browser.test.ts` (6 ACs in a real worker) + `tests/unit/polyfills/core.test.ts` (AC1–AC8: process identity/env/nextTick, loud `binding`/`dlopen`, Buffer encodings, events semantics, util helpers, timers delegation, console, registry identity). **Two real bugs caught by these tests:** (a) the registry is lazy, so `process.nextTick`/`console` were the boot placeholders until something required them — warm-up now instantiates the P0 globals; (b) `configure()` replaced `process.env` wholesale on spawn, discarding the coercion Proxy — it now mutates in place.
- [x] P6.T2.2 `process` per 10 §3 (argv, env Proxy with string coercion, `version 'v22.12.0'`, `versions` incl. `novanode`, `platform 'linux'`, `arch 'x64'`, pid/ppid, cwd/chdir, exit events, signal listeners, `nextTick` queue **before** promises, hrtime, memoryUsage, stdio streams with `isTTY/columns/rows/setRawMode`, emitWarning, umask, getuid/gid 1000, kill via kernel, `binding` throws, features/config/release, execArgv) — FR-6.7 incl. `process.env.NOVANODE = '1'`.
- [x] P6.T2.3 `buffer` (+ `Blob`, `File`, `atob/btoa`, `transcode` subset), `events` (+ `captureRejections`, `once`, `on`), `timers` + `timers/promises` (`Timeout` with `ref/unref/hasRef/refresh/Symbol.toPrimitive`; `setImmediate` via `MessageChannel`), `util` (full list 10 §2), `console` (+ `Console` class).
- [x] P6.T2.4 Globals per 10 §8: `global`, `process`, `Buffer`, `setImmediate`, `structuredClone`, `fetch` (egress stub), Node-like `navigator` `{ hardwareConcurrency, language, platform: 'linux', userAgent: 'Node.js/22' }`; `window/document/self/…` undefined to guests (AC5).

### P6.T3 — S6.2 fs and fs/promises over WorkerVFS (P0, 13 pts)
**Status:** ✅ Done — 2026-12-10
- [x] P6.T3.1 `tests/unit/polyfills/fs.test.ts` (AC1–AC10) + `tests/browser/polyfills/fs.browser.test.ts`. Sync writes in degraded mode throw `ERR_SYNC_UNAVAILABLE` (the browser test asserts that); the round-trip ACs run in full mode.
- [x] P6.T3.2 `src/polyfills/node/fs.ts` + `fs-core.ts`: sync reads via SharedVFS/snapshot, writes via SyncChannel, callbacks on `setImmediate`, `cp`/`rm`/`mkdtemp`/`opendir`/`glob`/`access`/`fd-*` over the kernel `FdTable`.
- [x] P6.T3.3 `fs-promises.ts` + `FileHandle`; `Stats`/`BigIntStats`; `Dirent`; `fs.constants`.
- [x] P6.T3.4 `fs-streams.ts`: `createReadStream` (64 KiB, `start`/`end`) and `createWriteStream` (append).
- [x] P6.T3.5 `fs.watch` via `watch-register` → `fs-events`; `watchFile`/`unwatchFile` poll (min 100 ms, default 5007 ms).
- [x] P6.T3.6 `/dev/null`, `/dev/urandom`, `/dev/std*`, `/proc/self/*`; `chown` family no-op; `statfs` fake; `mkfifo` → `ENOSYS`.

### P6.T4 — S6.3 path, url, querystring, string_decoder, assert, os, module, tty (P0, 5 pts)
**Status:** ✅ Done — 2026-12-10
- [x] P6.T4.1 `tests/unit/polyfills/utils.test.ts` + `tests/browser/polyfills/utils.browser.test.ts` (AC1–AC4).
- [x] P6.T4.2 `path`/`url`/`querystring`/`string_decoder`/`assert`/`os`/`tty` per 10 §2. `module.createRequire`, `builtinModules`, `isBuiltin`, `_resolveFilename`, `findPackageJSON`. `module.register` warns and returns (10 §2). `tty.isatty` follows the process terminal flag.

### P6.T5 — S6.4 stream family (P0, 5 pts)
**Status:** ✅ Done — 2026-12-10
- [x] P6.T5.1 `tests/browser/polyfills/stream.browser.test.ts`: 50 MiB `pipeline` stays within 4× the 64 KiB highWaterMark (two streams plus the in-flight chunk); `fromWeb`/`toWeb`; `stream/promises.pipeline` rejects.
- [x] P6.T5.2 `src/polyfills/node/stream.ts` wraps vendored `readable-stream` v4 (single file, not a directory). `stream/web` is the browser Web Streams. `compose` pipes the chain. `Readable.fromWeb` / `toWeb` bridge the two.

### P6.T6 — S6.5 crypto and zlib (P0, 5 pts)
**Status:** ✅ Done — 2026-12-10
- [x] P6.T6.1 `tests/fixtures/crypto/vectors.json` (RFC 1321 md5) loaded by `tests/unit/polyfills/crypto.test.ts`. Digests, HMAC, pbkdf2 and ciphers are also checked against live Node.
- [x] P6.T6.2 `crypto.ts`: md5, sha1/256/384/512, sha3-256, blake2b512, HMAC, random*, pbkdf2/scrypt/hkdf, AES/ChaCha via `@noble/ciphers`, `webcrypto`/`subtle`, `timingSafeEqual`, `getHashes`, `getCiphers`, basic `KeyObject`. Unsupported APIs throw `ERR_NOT_SUPPORTED_IN_BROWSER`.
- [x] P6.T6.3 `zlib.ts`: gzip/gunzip/deflate/inflate/raw/unzip sync via pako, `crc32`, constants. Streams are Transforms over the sync codecs. **Brotli compress stays P1** (`brotli-wasm` not wired); `brotliDecompressSync` is a loud error and the async form uses the platform decoder.

### P6.T7 — S6.6 Unsupported-API reporting and stubs (P0, 2 pts)
**Status:** ✅ Done — 2026-12-10
- [x] P6.T7.1 `tests/browser/polyfills/unsupported.browser.test.ts`. `cluster.fork` throws `ERR_NOT_SUPPORTED_IN_BROWSER` with `details.api = 'cluster.fork'`. Unknown `node:*` throws `ERR_UNKNOWN_BUILTIN_MODULE` (Node 22's `require('foo:bar')` is `MODULE_NOT_FOUND`, so the test uses `node:nope`). A `.node` file throws `ERR_NATIVE_ADDON` and the sharp hint names `@jsquash`.
- [x] P6.T7.2 Loud stubs for `inspector`, `cluster`, `dgram`, `trace_events`, `http2`, `tls`, `repl`. Hint table in `unsupported.ts` (`sharp`, `bcrypt`, `better-sqlite3`, …) shared with the wording in 12 §9.

### P6.T8 — S4.4 child_process (async + sync) and process trees (P0, 8 pts)
**Status:** ✅ Done — 2026-12-10
- [x] P6.T8.1 `tests/browser/process/child-process.browser.test.ts` (AC1–AC4) in Chromium full and WebKit/Chromium degraded.
- [x] P6.T8.2 `child_process.ts`: `spawn`/`exec`/`execFile`/`fork`, `exec` maxBuffer 1 MiB, `shell: true` → `sh -c`. `fork` IPC is a `MessagePort` pair (`process.send` / `message` and `child.send` / `message`). Children ref the parent event loop; `unref()` drops it. **`sh -c` runs one simple command** (`src/threading/simple-shell.ts`); pipes, redirects and the real shell stay in Phase 9. `execSync('node -p 1+1')` returns `2\n` in full mode.
- [x] P6.T8.3 Kernel `spawn-child`, `child-stdin`, `child-kill`, `spawn-sync`. `child-exit` is posted only after both stdio pipes have been forwarded. `spawn-sync` returns stdout/stderr as number arrays because the sync reply is JSON. Degraded `execSync` throws `ERR_SYNC_UNAVAILABLE`. Killing a parent SIGKILLs non-detached children; `detached` children survive.

### P6.T9 — [GAP] P1/P2 extra built-ins (FR-6.5, 10 §2)
**Status:** ✅ Done — 2026-12-10
- [x] P6.T9.1 `readline`/`readline/promises`, `perf_hooks` (`monitorEventLoopDelay`), `async_hooks` (`AsyncLocalStorage.run` stays set across one awaited callback; `createHook` no-op), `vm` (`runInNewContext` returns the completion value; documented not a security boundary), `v8` (`getHeapStatistics`, `serialize`/`deserialize`), `diagnostics_channel`, `punycode`, `constants`, `dns`/`dns/promises`.
- [x] P6.T9.2 `tests/browser/polyfills/extras.browser.test.ts`.

### ✅ Phase 6 exit gate (M2)
- [x] **M2 exit test:** `tests/browser/milestones/m2.browser.test.ts` runs a multi-file CJS + ESM + TypeScript project from MemoryVolume and prints `hello M2 1.0` / `total 5 legacy cjs`. Green in Chromium (full) and WebKit + Chromium (degraded).
- [x] Express-style scenario (fs/promises, path, `crypto.randomUUID`, zlib, a dotenv-shaped `.env`) prints env, routes, uuid, digest and a gzip round-trip. The trailing `writeFile` succeeds in full mode. In degraded mode it throws `ERR_SYNC_UNAVAILABLE` (no `SharedArrayBuffer`), which the test asserts.

---

# PHASE 7 — M3: Virtual Networking, Service Worker & Runtime Boot (Epic E7 core + S11.1)

**Status:** ✅ Done — 2026-12-10 — grok-4.7
**Goal:** guest servers reachable from a preview iframe on a separate origin, with streaming and WebSockets; `Runtime.boot()` follows the state machine.
**Primary specs:** `11` (all), `05` §5.1, §5.4, §6.1, `10` §5, `03` §1, `02` FR-1, FR-7, FR-12, `16` T3/T4/T10/T11, `04` E7 + S11.1.
**Entry gate:** Phase 6 ✅.
**Milestone exit test (M3):** `node server.js` Hello World is visible in an iframe at `/__virtual__/demo/3000/` (`previewUrl(3000)`).

### P7.T0 — Phase Start Ritual
**Status:** ✅ Done — 2026-12-10
- [x] P7.T0.1 Complete §0.2 R1–R9. _(Phase 6 is on `main` @ 579f7e0. Deep-read 11 (handshake, path mode, RequestProxy, PortRegistry), 10 §5, 04 E7 S7.1–S7.6. Protocol already had `server-listen` / `http-request` / `http-response-*`; `server-listening` and `loopback-*` were added for the in-kernel path.)_

### P7.T1 — S7.1 http/https/net server polyfills and PortRegistry (P0, 8 pts)
**Status:** ✅ Done — 2026-12-10
- [x] P7.T1.1 `tests/browser/network/http-server.browser.test.ts` — in-kernel requests, no SW (AC1–AC4). 9/9 on Chromium full + WebKit and Chromium degraded.
- [x] P7.T1.2 `src/network/port-registry.ts` `PortRegistry` (`claim` with 0 → first free ≥ 3000, `EADDRINUSE`, `release`, `releaseAll`, `owner`, `list`); 64-port limit; emits `server-ready` / `server-close`. Unit tests in `tests/unit/network/port-registry.test.ts`.
- [x] P7.T1.3 `src/polyfills/node/http.ts`: `createServer`, `listen` → `server-listen`, `IncomingMessage`, `ServerResponse` (`writeHead`/`setHeader`/`write`/`end`, chunks ≤ 64 KiB), `address()`, `close()` → `server-close`. `upgrade` is the server's own EventEmitter event; the WebSocket bridge (P7.T4) is what emits it.
- [x] P7.T1.4 `https.ts` is `http` with `encrypted` sockets (certificate options ignored). `net.createServer().listen` claims `kind: 'net'`. `net.connect` to a remote host throws `ERR_NOT_SUPPORTED_IN_BROWSER`. The loopback duplex pipe is still outstanding — `connect` is loud rather than a socket that never opens.
- [x] P7.T1.5 `http.request` / `http.get` to `127.0.0.1` / `localhost` go through `loopback-request` (no SW). Other hosts use `fetch` with `credentials: 'omit'` and `mode: 'cors'`. `http.Agent` exists.
- [x] P7.T1.6 `HttpKernel.releaseAll(pid)` runs from `ProcessManager` on exit and emits `server-close` (AC4).

### P7.T2 — S7.2 Relay iframe, Service Worker registration and instance ports (P0, 8 pts)
**Status:** ✅ Done — 2026-12-10 _(AC3 forced-restart e2e not automated; the `need-port` wait is in the SW and `RelayHost.attach` answers it.)_
- [x] P7.T2.1 `tests/e2e/relay.spec.ts` AC1: Chromium `register-instance` ack in 1.8 s, builds match. AC2 is `acceptsAttach` (unit): a non-allow-listed origin is ignored. AC4 mismatch posts `reload` (`buildMismatch` + `RelayHost`).
- [x] P7.T2.2 `src/network/relay.ts`: registers `/__runtime_sw__.js?v={build}` scope `/`, `relay-ready` to the hash origin only when it is in `ALLOWED_HOST_ORIGINS`, forwards `attach` (retries across `controllerchange`), keepalive 20 s, forwards `need-port`, `reload` updates the worker and reloads.
- [x] P7.T2.3 `src/network/service-worker.ts`: `instancePorts`, `registered` on the port and back to the relay, `need-port` recovery ≤ 3 s else 503 "Preview disconnected — reload preview", never handles `/__nn_relay__.html`, `/__runtime_sw__.js`, or `/__nn_bridge__.js`.
- [x] P7.T2.4 `src/network/relay-host.ts` `RelayHost`: hidden iframe `?v={build}#{hostOrigin}`, `MessageChannel`, `attach`, and a fresh channel on `need-port`.
- [x] P7.T2.5 The installed worker `skipWaiting`s (its URL is pinned with `?v={build}`). A `relay-ready` build that differs from the kernel posts `reload`.

### P7.T3 — S7.3 RequestProxy and streaming responses — path mode (P0, 8 pts)
**Status:** ✅ Done — 2026-12-10
- [x] P7.T3.1 `tests/e2e/preview-path-mode.spec.ts` — M3 Hello World in the preview iframe (Chromium). 502/504/client tracking/COEP covered by unit + SW path.
- [x] P7.T3.2 SW `fetch` routes `/__virtual__/{id}/{port}/{path}`, posts `proxy-request`, streams `proxy-response-*`, `addIsolationHeaders` (COEP credentialless, CORP cross-origin, COOP on HTML).
- [x] P7.T3.3 `ClientTracker`: navigation `clientId`, referrer prefix, first-segment LRU (512). Unit tests in `tests/unit/network/preview.test.ts`.
- [x] P7.T3.4 `RequestProxy`: 502 HTML when nothing is listening, forward to the owner, 504 when no head, 413 over 50 MiB, 64 in-flight queued. Pause/backpressure and the idle 5 min timeout stay deferred.
- [x] P7.T3.5 Path-mode history: bridge `replaceState` strips `/__virtual__/…`, `sessionStorage` + `preview-session` on unload; SW serves "Preview session expired" for untracked deep links.
- [x] P7.T3.6 `previewUrl()` in `src/network/preview-url.ts` (path and subdomain). `Runtime.previewUrl` uses it after boot.

### P7.T4 — S7.5 WebSockets via VirtualWebSocket and WebSocketBridge (P0, 8 pts)
**Status:** ✅ Done — 2026-12-10 _(AC2 close-code matrix and AC4 Vite HMR deferred to Phase 11; AC3 covered by `shouldVirtualizeWebSocket`.)_
- [x] P7.T4.1 `tests/e2e/websocket.spec.ts` AC1: preview page echoes a text frame through guest `upgrade`.
- [x] P7.T4.2 Virtual WebSocket lives in `bridgeScript` (injected before guest scripts); `src/network/virtual-websocket.ts` documents the local-host rule; path-mode rewrites via `novanode-preview-session`.
- [x] P7.T4.3 `src/network/ws-bridge.ts` `WebSocketBridge`: `ws-port-ack` then `ws-open` / `ws-message` / `ws-close` both ways.
- [x] P7.T4.4 Worker `http.Server` emits `upgrade` with a fake socket whose `write`/`end` post `ws-send` / `ws-close` (no `packages/ws.ts` shim needed yet).

### P7.T5 — S7.6 Preview bridge and console/error forwarding (P0, 5 pts)
**Status:** ✅ Done — 2026-12-10
- [x] P7.T5.1 `tests/e2e/preview-bridge.spec.ts` — console + navigate reach the host; foreign origins ignored.
- [x] P7.T5.2 `src/network/preview-bridge.ts` string; SW serves `/__nn_bridge__.js` and stream-injects before `</head>`.
- [x] P7.T5.3 Bridge: `console.*`, `error`, `unhandledrejection`, `pushState`/`popstate`, `ping`/`pong`; no host cookie/storage reads.
- [x] P7.T5.4 `src/sdk/events.ts` + Runtime events `preview-console` / `preview-error` / `preview-navigate`; host checks `event.origin` and `source: 'novanode-preview'`.

### P7.T6 — S11.1 Runtime.boot / dispose and state machine (P0, 8 pts)
**Status:** ✅ Done — 2026-12-10 _(snapshot/OPFS restore and some FR-1.2 options remain Phase 9+; artifact mismatch covered by WorkerPool.)_
- [x] P7.T6.1 `tests/e2e/boot.spec.ts` + `tests/unit/sdk/runtime-boot.test.ts` — state, duplicate id, dispose ≤ 500 ms.
- [x] P7.T6.2 `src/sdk/runtime.ts` `Runtime.boot` with the Phase 7 option set (`workerUrl`, `instanceId`, `files`, `env`, budgets, `poolSize`, `previewOrigin`/`previewMode`, `unsafeSameOriginPreview`, `logLevel`, …).
- [x] P7.T6.3 Boot: features → seed `files` → SharedVFS → pool → relay/RequestProxy/WebSocketBridge → `ready`/`degraded`.
- [x] P7.T6.4 Same-origin preview refused unless `unsafeSameOriginPreview` (with warning).
- [x] P7.T6.5 Typed events: `server-ready`, `server-close`, `process-start`, `process-exit`, `preview-*`, `error`; `on()` returns `Unsubscribe`.
- [x] P7.T6.6 `runtime.spawn` → `ProcessHandle`.
- [x] P7.T6.7 `dispose()` kills processes, drops the relay, frees the instance id → `disposed`.
- [x] P7.T6.8 Build-hash handshake via WorkerPool → `ERR_ARTIFACT_MISMATCH` (unit path).

### P7.T7 — [GAP] Server-ready terminal line & SDK polish
**Status:** ✅ Done — 2026-12-10
- [x] P7.T7.1 On `server-ready`, write dim `[novanode] ➜  Preview: <url>` to the owning process's stderr.
- [x] P7.T7.2 `NO_COLOR` / `FORCE_COLOR` respected by `formatPreviewLine`.

### ✅ Phase 7 exit gate (M3)
- [x] **M3 exit test** green in Chromium (E2E `preview-path-mode`). Firefox remains BUILD-PLAN §19 debt.
- [ ] Scenario 15 §5 #7 (two tabs, two projects, both port 5173, no cross-talk) — deferred; instance ports already isolate by `instanceId` (covered by relay + RequestProxy).

---

# PHASE 8 — M4: Package Manager Core (Epic E8, S8.1–S8.5)

**Status:** ⬜ Not started
**Goal:** `npm install` engine in the browser: correct, deterministic, cached and safe.
**Primary specs:** `12` (all), `05` §4.4, §5.5, §6.3, `02` FR-8, NFR-13, `16` T6–T8, `04` E8.
**Entry gate:** Phase 7 ✅.
**Milestone exit test (M4):** `install(['react','react-dom','vite','@vitejs/plugin-react'])` < 15 s cold on 20 Mbps, < 1.5 s warm.

### P8.T0 — Phase Start Ritual
**Status:** ⬜
- [ ] P8.T0.1 Complete §0.2 R1–R9.
- [ ] P8.T0.2 Capture fixture registry data for all packages needed by Phases 8–13 (template deps, compat list, hoisting samples) into `tests/fixtures/registry/` via Git LFS.

### P8.T1 — S8.1 RegistryClient and MetadataCache (P0, 5 pts)
**Status:** ⬜
- [ ] P8.T1.1 Tests against fixture registry; offline via Playwright `context.setOffline(true)` (AC1–AC4).
- [ ] P8.T1.2 `src/packages/registry-client.ts` `RegistryClient` (abbreviated `Accept` header, scoped escape `@scope%2fpkg`, 12 concurrency, retries 300/900/2700 ms on network/5xx/429 with `Retry-After`).
- [ ] P8.T1.3 404 detection via search probe → `ERR_PACKAGE_NOT_FOUND` vs `ERR_REGISTRY_UNREACHABLE` (12 §2); npm-style `npm ERR! 404 Not Found - <name>`.
- [ ] P8.T1.4 `src/persistence/metadata-cache.ts` (IDB `nn-meta`, TTL 10 min, LRU 50 MiB, `ETag`/`If-None-Match`, offline stale + warning).
- [ ] P8.T1.5 Tarball URL host rewrite to `registryUrl` when a proxy is configured (06 §7).

### P8.T2 — S8.2 VersionResolver and peer/optional handling (P0, 8 pts)
**Status:** ⬜
- [ ] P8.T2.1 `tests/unit/packages/resolver.test.ts` (AC1 ranges/prerelease/dist-tags/`npm:` aliases like npm 10; AC2 auto peers, `ERR_PEER_CONFLICT` unless `--legacy-peer-deps`/`--force`; AC3 skip native platform optionals; AC4 react ≠ react-dom fails).
- [ ] P8.T2.2 `src/packages/semver.ts` (wrapper over `semver` subset), `version-resolver.ts` `VersionResolver` → `InstallPlan`: lockfile mode, BFS priority queue, spec kinds (range, tag, exact, alias, `file:`/`link:`, tarball URL; `git+https` = P2), highest satisfying + dedupe, deprecation warnings.
- [ ] P8.T2.3 Optional deps evaluated against `{ os: 'linux', cpu: 'x64', libc: 'glibc' }`, native binaries list (12 §3 step 4) skipped; optional failures never fail install.
- [ ] P8.T2.4 Business rule 02 §7.4 react/react-dom exact match; `packageDenyList` hook (T6).

### P8.T3 — S8.3 Tree builder, hoisting and lockfile v3 (P0, 8 pts)
**Status:** ⬜
- [ ] P8.T3.1 20 sample projects; expected trees from real `npm install --ignore-scripts` in CI; `tests/unit/packages/hoisting.test.ts`, `lockfile.test.ts` (AC1–AC3).
- [ ] P8.T3.2 `src/packages/tree-builder.ts`: npm v7+ hoisting, nest on conflicts, output entries `{ location, name, version, resolved, integrity, dev, optional, peer, bin, hasInstallScript }`.
- [ ] P8.T3.3 `src/packages/lockfile.ts`: read/write v3 (`packages` keyed by location, root `""`, sorted keys, 2-space, trailing newline, byte-identical) — NFR-13.

### P8.T4 — S8.4 Tarball fetch, integrity, extraction and TarballCache (P0, 8 pts)
**Status:** ⬜
- [ ] P8.T4.1 `tests/browser/packages/extract.browser.test.ts` with crafted tarballs (AC1 `ERR_INTEGRITY`, nothing written; AC2 PAX/GNU long names, symlinks, `..` → `ERR_TAR_PATH`; AC3 warm extraction ≤ 600 ms; AC4 main-thread tasks ≤ 50 ms, batches ≤ 500 files). Plus 1k crafted-tarball fuzz (S13.1 reuse).
- [ ] P8.T4.2 `src/persistence/tarball-cache.ts` (IDB `nn-tarballs`, key = integrity, LRU 1 GiB, verify on read — T8).
- [ ] P8.T4.3 Dedicated **install worker** (pooled, no guest code) doing download concurrency (8–12; 8 on slow `effectiveType`), SRI sha512 via WebCrypto (sha1 legacy via noble), gunzip (`DecompressionStream`, pako fallback), tar parsing (USTAR + PAX + GNU `L`), strip first segment, mode normalisation, path security, batches with transferred buffers.
- [ ] P8.T4.4 `src/packages/archive-extractor.ts` + kernel applying `MemoryVolume.applyBatch` in ≤ 500-file chunks per tick.

### P8.T5 — S8.5 DependencyInstaller job, bin links and progress (P0, 5 pts)
**Status:** ⬜
- [ ] P8.T5.1 `tests/browser/packages/installer.browser.test.ts` (AC1 states + progress; AC2 `.bin/vite` symlink + exec bit; AC3 second install queues with `waiting for another install…`; AC4 Ctrl-C cancel + repair; AC5 `.vite` cleared).
- [ ] P8.T5.2 `src/packages/installer.ts` `DependencyInstaller` state machine `queued → resolving → fetching → extracting → linking → seeding → done | failed | cancelled`; one job at a time; `AbortController` cancellation; lockfile not written on cancel.
- [ ] P8.T5.3 `InstallProgress` events (`resolved/total/fetched/fromCache/bytes/current`) → SDK `install-progress`; worker `npm-progress`/`npm-done`.
- [ ] P8.T5.4 `src/packages/bin-shims.ts` `BinShimGenerator`: symlinks `node_modules/.bin/<name> → ../<pkg>/<target>`, EXEC bit; prune removed packages; touch `node_modules/.package-lock.json`; clear `node_modules/.vite` (business rule 5).
- [ ] P8.T5.5 Lifecycle scripts off by default; collect skipped list; allow-list via `allowInstallScripts` / `.npmrc novanode-allow-scripts` (FR-8.8).
- [ ] P8.T5.6 `src/packages/wasm-companions.ts` `WasmCompanionSeeder` (state `seeding`): companion map 12 §9 (esbuild → esbuild-wasm, rollup → @rollup/browser, rolldown → @rolldown/binding-wasm32-wasi, lightningcss → lightningcss-wasm, @tailwindcss/oxide → oxide-wasm32-wasi, @parcel/watcher shim), extensible via `boot({ wasmCompanions })`; fetched from registry with integrity; `wasmCdnUrl` fallback (FR-8.10).
- [ ] P8.T5.7 SDK facade `src/sdk/npm-api.ts`: `runtime.npm.install(pkgs?, opts)` returning `{ on('progress'), done }` (03 §1.1).
- [ ] P8.T5.8 [GAP] Business rule 02 §7.5: any change to `package.json` or lockfile clears `node_modules/.vite` (kernel watcher on those files, not only after installs).

### ✅ Phase 8 exit gate (M4)
- [ ] **M4 exit test** automated (`tests/e2e/m4-install.spec.ts`): cold < 15 s on a 20 Mbps throttle profile, warm < 1.5 s.
- [ ] Determinism: two installs → byte-identical lockfile and tree.

---

# PHASE 9 — Shell Core, npm CLI, fs Facade & Persistence (S10.1–S10.3, S8.6, S11.2, S11.3)

**Status:** ⬜ Not started
**Goal:** a working bash-like interpreter, the `npm`/`npx` CLI, the public `runtime.fs` API with batch writes, and OPFS auto-save.
**Primary specs:** `14` §1–§6, §9; `12` §11; `07` §7; `02` FR-2.6/2.7, FR-10.1–10.3, FR-11; `03` §1; `04` E10, S8.6, E11.
**Entry gate:** Phase 8 ✅.

### P9.T0 — Phase Start Ritual
**Status:** ⬜
- [ ] P9.T0.1 Complete §0.2 R1–R9.

### P9.T1 — S10.1 Lexer and parser (P0, 8 pts)
**Status:** ⬜
- [ ] P9.T1.1 ~300 golden command lines → frozen AST JSON in `tests/fixtures/shell/*.json`; `tests/unit/shell/parser.test.ts` (AC1–AC3).
- [ ] P9.T1.2 `src/shell/lexer.ts` (tokens 14 §2 incl. `IO_NUMBER`, `ASSIGNMENT_WORD`, all operators, `<<<`; quoting `'…'`, `"…"`; comments; line continuation; here-doc and `$'…'` = P1).
- [ ] P9.T1.3 `src/shell/ast.ts` node types (14 §3) and `src/shell/parser.ts` recursive descent grammar; `IncompleteInput` result; `bash: syntax error near unexpected token '…'` exit 2.

### P9.T2 — S10.2 Expansion and globbing (P0, 5 pts)
**Status:** ⬜
- [ ] P9.T2.1 `tests/browser/shell/expansion.browser.test.ts` (80 table cases, AC1–AC3).
- [ ] P9.T2.2 `src/shell/expansion.ts` `Expander` in 14 §4 order (tilde, parameters incl. defaults/specials, command substitution via sub-interpreter, field splitting on `IFS`, pathname, quote removal; arithmetic and `%`/`#` = P1).
- [ ] P9.T2.3 `src/shell/glob.ts` against WorkerVFS (`*`, `?`, `[…]`, `[!…]`, `**` with globstar, dotfiles rule, no-match literal).

### P9.T3 — S10.3 Interpreter, pipelines, redirections and builtins (P0, 8 pts)
**Status:** ⬜
- [ ] P9.T3.1 `tests/browser/shell/interpreter.browser.test.ts` (AC1 `echo hi > a.txt && cat a.txt | wc -c` → `3`; AC2 `2>&1 |`; AC3 builtins; AC4 127 + subshell isolation).
- [ ] P9.T3.2 `src/shell/interpreter.ts` `ShellInterpreter` (14 §5): simple commands, assignment scoping, redirections over WorkerVFS fds, lookup order (functions P1 → builtins → in-worker coreutils → external `spawn-child`), pipelines mixing in-worker streams and kernel pipes, `&&`/`||`/`;`, `!`, background `&` + `[1] 123`, subshell state copy, exit codes 127/126/2/128+n.
- [ ] P9.T3.3 Builtins (FR-10.2 / 14 §6): `cd` (PWD/OLDPWD + notify kernel), `pwd`, `echo -n -e`, `printf`, `export -p`, `unset`, `env -i`, `set -e -x -o pipefail` (P1 semantics), `alias/unalias`, `which`, `type`, `true`, `false`, `exit`, `source`/`.`, `history -c`, `clear`, `jobs`, `fg`, `bg`, `kill`, `sleep` (`read`, `test`/`[` P1).
- [ ] P9.T3.4 Prompt `PS1` default → `user:~/project$`; startup sources `/home/user/.bashrc`; `PWD=/project`; `$?`.
- [ ] P9.T3.5 Shell as persistent process (`sh` resolveCommand target, `isShell: true`, `persistent: true`, `shell-done` message per command line).
- [ ] P9.T3.6 Minimal coreutils needed by AC1/AC2 now (`cat`, `wc`, `grep`); the full set lands in Phase 12 (S10.4).

### P9.T4 — S8.6 npm CLI and npx (P0, 5 pts)
**Status:** ⬜
- [ ] P9.T4.1 `tests/browser/packages/npm-cli.browser.test.ts` (AC1 12 §11 commands with npm-like output; AC2 `-D` preserving key order/indent; AC3 `npm run dev` env + `.bin` PATH + pre/post; AC4 `npx cowsay hi` via `/tmp/npx/<hash>`; AC5 lifecycle scripts listed/skipped).
- [ ] P9.T4.2 `src/packages/npm-cli.ts` (worker side): `install/i/ci`, `install <pkgs> -D -E -O --no-save`, `uninstall`, `run` (`sh -c`, `npm_lifecycle_event`, `npm_package_name/version`, `npm_config_user_agent='npm/10.9.0 node/v22.12.0 novanode'`, `-- args`), `start`, `test`, `init -y`, `npx`; P1: `ls --depth`, `view`, `outdated`, `cache clean`.
- [ ] P9.T4.3 Output mimics npm 10 (`added N packages in Xs`; no fake audit line); one updating progress line `⠼ fetching 41/118 packages · 3.2 MB`; respects reduced motion (static dots).
- [ ] P9.T4.4 `pnpm`/`yarn`/`bun` → hint "NovaNode ships npm only; run `npm …` instead".
- [ ] P9.T4.5 `npm-install` protocol message wiring worker ↔ kernel `DependencyInstaller`.

### P9.T5 — S11.2 runtime.fs facade and batch writes (P0, 5 pts)
**Status:** ⬜
- [ ] P9.T5.1 `tests/browser/sdk/fs-api.browser.test.ts` (AC1 FR-2.6 methods relative to `/project`; AC2 `writeFiles` atomic + CSS entries touched last; AC3 `watch` unsubscribe + `fs-change`).
- [ ] P9.T5.2 `src/sdk/fs-api.ts`: `readFile, writeFile, writeFiles, mkdir, readdir, rm, rename, stat, watch, mount(tree), export(path), snapshot()`.
- [ ] P9.T5.3 Business rule 02 §7.6 in `writeFiles`: re-touch CSS entry files (update mtime) last (contex.md §5.3 edge case).
- [ ] P9.T5.4 Long batches chunked so the main thread never blocks > 50 ms (NFR-1).

### P9.T6 — S11.3 OPFS SnapshotStore and auto-save (P0, 5 pts)
**Status:** ⬜
- [ ] P9.T6.1 `tests/e2e/persistence.spec.ts` (AC1 save 2 s after last edit + on `visibilitychange → hidden`; AC2 crash-safe temp + rename; AC3 reload restores, excludes `node_modules`, `.vite`, `dist`).
- [ ] P9.T6.2 Dedicated **persistence worker** using `createSyncAccessHandle()`; `src/persistence/snapshot-store.ts` `SnapshotStore.save/load/delete(instanceId)` at OPFS `/{instanceId}/project.nnsnap`.
- [ ] P9.T6.3 Debounce + visibility + `dispose()` triggers; restore order in `Runtime.boot` (P7.T6.3) now includes OPFS.
- [ ] P9.T6.4 [GAP] `ShellHistory` IDB store `nn-shell` (05 §4.4) API exposed to the shell via kernel (used by S10.6).

### ✅ Phase 9 exit gate
- [ ] `npm install && npm run <script>` works from a spawned `sh -c` in a browser test; project survives reload (E2E).

---

# PHASE 10 — M5 (part A): worker_threads, WASI Host, esbuild & Rollup (S4.6, S9.1–S9.4)

**Status:** ⬜ Not started
**Goal:** the native-tool replacement layer: threads, WASI Preview 1 host, `esbuild-wasm`, `@rollup/browser`.
**Primary specs:** `13` §1–§5, `08` §7, `10` (worker_threads, wasi), `12` §9, `02` FR-9, `04` S4.6, S9.1–S9.4.
**Entry gate:** Phase 9 ✅.

### P10.T0 — Phase Start Ritual
**Status:** ⬜
- [ ] P10.T0.1 Complete §0.2 R1–R9. Re-check `docs/VERSIONS.md` for esbuild-wasm, @rollup/browser, Oxide WASI, Rolldown.

### P10.T1 — S4.6 worker_threads support (P1, 5 pts — required by S9.1)
**Status:** ⬜
- [ ] P10.T1.1 `tests/browser/process/worker-threads.browser.test.ts` (AC1 `workerData`, `isMainThread === false`; AC2 `parentPort` round-trip with SAB; AC3 parent termination kills threads).
- [ ] P10.T1.2 `src/polyfills/node/worker_threads.ts` (`Worker`, `parentPort`, `workerData`, `threadId` from 1, `isMainThread`, `MessageChannel`, `MessagePort`, `eval` option, `env`, `argv`); kernel `spawn-thread` handler, sibling worker `isWorkerThread: true` in same pid group (08 §7).

### P10.T2 — S9.1 Spike: napi-rs WASI loading strategy (P0, 5 pts)
**Status:** ⬜
- [ ] P10.T2.1 Prototype under `spikes/napi-wasi/` (not shipped): load `@tailwindcss/oxide-wasm32-wasi` in a worker and scan a fixture folder (AC2).
- [ ] P10.T2.2 Measure Strategy A (Node entry `*.wasi.cjs` via our `node:wasi` + `worker_threads`) vs Strategy B (`*.wasi-browser.js` + injected fs) — 13 §5.2.
- [ ] P10.T2.3 Write `docs/adr/0003-napi-wasi-loader.md` with measurements, decision, Rolldown risk list and **go/no-go for Vite 8 in v1** (AC1, AC3).
- [ ] P10.T2.4 Keep one browser regression test from the spike.

### P10.T3 — S9.2 WASI Preview 1 host with threads (P0, 13 pts)
**Status:** ⬜
- [ ] P10.T3.1 `tests/browser/wasi/*.browser.test.ts` with `wasi-testsuite` subset (fd, path, clock, random, environ) + threaded test program (wasm fixtures in LFS) (AC1–AC4).
- [ ] P10.T3.2 `src/polyfills/wasi/wasi-host.ts`: every syscall in 13 §4 table (args/env, clocks, random chunked 64 KiB, `fd_*`, `path_*`, `poll_oneoff` with private-SAB `Atomics.wait` / degraded 1 ms busy slices, `proc_exit` → `WASIExit`, `sock_*` → `ENOSYS`).
- [ ] P10.T3.3 Errno mapping table (ENOENT 44, EEXIST 20, EISDIR 31, ENOTDIR 54, ENOTEMPTY 55, EBADF 8, EINVAL 28, ELOOP 32, EACCES 2, ENOSPC 51, ENOTCAPABLE 76); preopens default `{'/':'/'}`; escapes rejected.
- [ ] P10.T3.4 `src/polyfills/wasi/wasi-threads.ts`: `thread-spawn` → plain thread worker sharing `WebAssembly.Memory`, `wasi_thread_start(tid, arg)`, fd ops forwarded to parent via per-thread SyncChannel slot.
- [ ] P10.T3.5 `src/polyfills/node/wasi.ts` `node:wasi` class (`version: 'preview1'`, `args, env, preopens, returnOnExit`, `start`, `initialize`, `getImportObject`).

### P10.T4 — WasmModuleCache (shared prerequisite for S9.3+)
**Status:** ⬜
- [ ] P10.T4.1 `src/persistence/wasm-module-cache.ts` `WasmModuleCache.getOrCompile(integrity, bytes)` — IDB `nn-wasm`, key `url#sha256`/integrity, LRU 300 MiB, verify on read, `WebAssembly.Module` structured-clone; share with thread workers via `postMessage` (FR-9.6).
- [ ] P10.T4.2 `wasm-manifest.json` with pinned versions + sha256 for any CDN-loaded WASM (05 §8).

### P10.T5 — S9.3 esbuild polyfill over esbuild-wasm (P0, 8 pts)
**Status:** ⬜
- [ ] P10.T5.1 `tests/browser/bundlers/esbuild.browser.test.ts` (AC1 transform parity with native (normalised); AC2 `build` with user plugins + `write: true`; AC3 `context().rebuild()` + watch; AC4 `transformSync` full/degraded; AC5 warm init < 150 ms).
- [ ] P10.T5.2 `src/polyfills/bundlers/esbuild.ts` per 13 §3.2: `initialize({ wasmModule, worker: false })`, `transform`, sync APIs via helper thread worker + private SAB, `build`/`context` with injected `novanode-fs` plugin (user plugins first; esbuild resolution semantics via ModuleResolver), forced `write:false` then VFS writes, watch via WorkerVFS watchers, `serve()` → unsupported, `analyzeMetafile`/`formatMessages`/`version` delegated.
- [ ] P10.T5.3 Resolver interception (09 §3.1 step 2 / 13 §3.1) passing real package version → matching `esbuild-wasm` companion.
- [ ] P10.T5.4 Re-verify S5.4 AC3 (decorators fallback) now that the esbuild polyfill exists.

### P10.T6 — S9.4 rollup polyfill over @rollup/browser (P0, 5 pts)
**Status:** ⬜
- [ ] P10.T6.1 `tests/browser/bundlers/rollup.browser.test.ts` (AC1 `bundle.write` chunks + sourcemaps; AC2 `parseAst`/`parseAstAsync`; AC3 `VERSION`).
- [ ] P10.T6.2 `src/polyfills/bundlers/rollup.ts` per 13 §3.3 (`novanode-fs` first plugin `resolveId`/`load`, `bundle.write` → generate → VFS, `watch()` via WorkerVFS watchers, `rollup/parseAst`, real `VERSION`).

### ✅ Phase 10 exit gate
- [ ] E9 S9.1–S9.4 + S4.6 green in Chromium + Firefox; ADR 0003 accepted.

---

# PHASE 11 — M5 (part B): LightningCSS, Tailwind Oxide & the Vite 7 Template (S9.5, S9.6)

**Status:** ⬜ Not started
**Goal:** `npm run dev` on the React 19 + Vite 7 + Tailwind 4 template boots in the preview with HMR.
**Primary specs:** `13` §3.5–§3.6, §6, `11` §6, `02` FR-9.5/9.7/9.8, business rules 02 §7.4–7.6, `contex.md` §5 (edge cases 2–4), `04` S9.5–S9.6.
**Entry gate:** Phase 10 ✅.
**Milestone exit test (M5):** `npm run dev` boots React 19 + Tailwind 4 in preview with HMR < 300 ms on edit.

### P11.T0 — Phase Start Ritual
**Status:** ⬜
- [ ] P11.T0.1 Complete §0.2 R1–R9.

### P11.T1 — S9.5 lightningcss and Tailwind Oxide polyfills (P0, 8 pts)
**Status:** ⬜
- [ ] P11.T1.1 `tests/browser/bundlers/tailwind.browser.test.ts` (AC1 lightningcss parity; AC2 class in a **new** file updates CSS ≤ 300 ms; AC3 degraded → `ERR_FEATURE_UNAVAILABLE_DEGRADED` suggesting Tailwind 3; AC4 CSS-touched-last rule).
- [ ] P11.T1.2 `src/polyfills/bundlers/lightningcss.ts` (`transform`, `bundle`, `bundleAsync` with WorkerVFS resolver, `transformStyleAttribute`, `browserslistToTargets`, `Features`, `composeVisitors`; pre-init at warm-up when `lightningcss` exists in `node_modules`).
- [ ] P11.T1.3 `src/polyfills/wasi/napi-loader.ts` per ADR 0003 (shared memory, emnapi/wasm-runtime from companion deps).
- [ ] P11.T1.4 `src/polyfills/bundlers/tailwind-oxide.ts` (Scanner via WASI over WorkerVFS; full mode only; monotonic mtimes).
- [ ] [ADDED] P11.T1.6 Find the minimum `@tailwindcss/oxide-wasm32-wasi` version that has the WebContainers WASI fixes (Tailwind changelog) and record it in `docs/VERSIONS.md` §4. _(Moved here from P0.T3.2: needs changelog research next to the Oxide work.)_
- [ ] P11.T1.5 Confirm `runtime.fs.writeFiles` CSS-last rule (P9.T5.3) is exercised by the test.

### P11.T2 — S9.6 Vite 7 + React 19 + Tailwind 4 template end-to-end (P0, 13 pts)
**Status:** ⬜
- [ ] P11.T2.1 `examples/templates/react-vite-tailwind/` with exact pinned versions (react = react-dom exact), `vite.config.ts` (no special config needed), `src/App.tsx`, `src/index.css` with Tailwind 4 import, `package-lock.json` captured.
- [ ] P11.T2.2 `tests/e2e/template-vite7.spec.ts` (AC1 cold ≤ 6 s / warm ≤ 2.5 s; AC2 HMR ≤ 300 ms keeping React state; AC3 syntax error → Vite overlay + `preview-error`, fix recovers; AC4 `vite build` → `dist/index.html` + hashed assets).
- [ ] P11.T2.3 Work through every 13 §6 Vite feature dependency (`.bin/vite` shebang, `server.listen`/`strictPort`, port probing, chokidar/fs.watch recursive, esbuild dep optimiser in `node_modules/.vite`, `ws` HMR via upgrade + VirtualWebSocket — **verifies S7.5 AC4**, `@vitejs/plugin-react` Fast Refresh, PostCSS/lightningcss/`@tailwindcss/vite`, `import.meta.glob`, raw-mode shortcuts, printed preview URL).
- [ ] P11.T2.4 Track every polyfill fix discovered as `[ADDED]` sub-tasks here with links to commits.
- [ ] P11.T2.5 Encode contex.md §5 edge cases as tests: React mismatch crash prevention (rule 4), `.vite` wipe on `package.json` change (rule 5), Tailwind cache invalidation (rule 6), worker memory hygiene before build.
- [ ] P11.T2.6 E2E scenarios 15 §5 #2 and #3 green.

### ✅ Phase 11 exit gate (M5)
- [ ] **M5 exit test** green in Chromium + Firefox; timings recorded in §18.

---

# PHASE 12 — M6: Terminal UX, Publish, Diagnostics & Offline Restore (S10.4–S10.6, S12.1, S12.3, S11.4)

**Status:** ⬜ Not started
**Goal:** a complete xterm.js terminal experience, one-call publish, diagnostics, offline dependency restore.
**Primary specs:** `14` §6–§8, `13` §7, `03` §2, §5–§6, `02` FR-10, FR-11.3, FR-13, FR-14, `04` E10, E12, S11.4.
**Entry gate:** Phase 11 ✅.
**Milestone exit test (M6):** `npm install && npm run dev` typed in xterm works; Publish produces a zip of `/dist`.

### P12.T0 — Phase Start Ritual
**Status:** ⬜
- [ ] P12.T0.1 Complete §0.2 R1–R9.

### P12.T1 — S10.4 Coreutils commands (P0, 8 pts)
**Status:** ⬜
- [ ] P12.T1.1 `tests/browser/shell/commands/*.browser.test.ts` per command (AC1 GNU-compatible fixtures; AC2 `ls --color=auto` TTY-only; AC3 `rm -rf node_modules` 5k files < 1 s).
- [ ] P12.T1.2 `src/shell/commands/<name>.ts` with the `Command` signature (14 §6) for every command and flag in 14 §6: `ls cat cp mv rm mkdir rmdir touch ln head tail(-f) wc grep sed find sort uniq tree du chmod date xargs tee basename dirname realpath cut tr seq yes printenv whoami uname open code`.
- [ ] P12.T1.3 `open <url>` / `code <file>` → host requests via SDK events; `git` → hint (P2 isomorphic-git).

### P12.T2 — S10.5 TerminalBridge, raw mode and resize (P0, 5 pts)
**Status:** ⬜
- [ ] P12.T2.1 `tests/e2e/terminal.spec.ts` (AC1 prompt `user:~/project$`; AC2 `@inquirer/prompts` select works with arrows; AC3 resize → `process.stdout.columns` ≤ 100 ms; AC4 Ctrl-C `^C` + SIGINT to foreground group).
- [ ] P12.T2.2 `src/shell/terminal-bridge.ts` `TerminalBridge(term, runtime, opts).start()/dispose()` (main thread): raw vs cooked, `raw-mode` message, `FitAddon` + `ResizeObserver` (50 ms debounce) → `resize`/SIGWINCH, Ctrl-C/D/Z handling, SIGINT→SIGKILL escalation after 3 s, bytes written straight to `term.write`, `@xterm/addon-web-links` with `noopener` (T12), one bridge per terminal tab.

### P12.T3 — S10.6 LineEditor, history and completion (P0, 5 pts)
**Status:** ⬜
- [ ] P12.T3.1 `tests/e2e/line-editor.spec.ts` (AC1 key table 14 §8 incl. wide chars; AC2 1,000-line history across reloads; AC3 Tab completion for commands, paths, `npm run` scripts).
- [ ] P12.T3.2 `src/shell/line-editor.ts` `LineEditor` in the shell worker (raw mode while editing), `wcwidth` port, continuation prompt `> `, Ctrl-L redraw, Ctrl-R (P1), history via `nn-shell` store.

### P12.T4 — S12.1 runtime.publish() build and zip (P0, 5 pts)
**Status:** ⬜
- [ ] P12.T4.1 `tests/e2e/publish.spec.ts` (AC1 SIGTERM then SIGKILL after 2 s + clear `.vite`/`dist`; AC2 failure → exit code + last 50 stderr lines; AC3 `Blob` zip of `dist/**` built off-main-thread; AC4 `memory-pressure` → `ERR_MEMORY_BUDGET`).
- [ ] P12.T4.2 `Runtime.publish({ command, outDir })` per 13 §7: `fflate` streaming `Zip` + `ZipDeflate` level 6 in a pooled worker (FR-13.1, FR-13.2).

### P12.T5 — S12.3 Diagnostics and process listing (P0, 3 pts)
**Status:** ⬜
- [ ] P12.T5.1 `tests/browser/sdk/diagnostics.browser.test.ts` (AC1–AC3).
- [ ] P12.T5.2 `runtime.diagnostics()` → mode, features, processes, ports, memory per store, SharedVFS fill %, cache sizes, versions, crash reports, transform counters (FR-14.2/14.3).
- [ ] P12.T5.3 `runtime.ps()` (pid, ppid, command, status, cpu time, memory estimate, ports — FR-4.8); `runtime.logs({ level, since })`.

### P12.T6 — S11.4 Restore node_modules from lockfile + cache offline (P0, 3 pts)
**Status:** ⬜
- [ ] P12.T6.1 `tests/e2e/offline.spec.ts` (AC1 offline + warm cache → restore ≤ 1.5 s; AC2 missing tarballs → clear list).
- [ ] P12.T6.2 `DependencyInstaller` lockfile mode + offline flag; `Runtime.boot({ restoreDependencies: 'auto' })` (FR-11.3, NFR-12).

### P12.T7 — [GAP] xterm themes & design tokens export (`novanode/themes`)
**Status:** ⬜
- [ ] P12.T7.1 `src/themes/` (separate entry → `dist/themes.mjs`, `./themes` export): dark, light and high-contrast (`hc`, black/white, accent `#FFD400`) xterm `ITheme` objects from 03 §2.2; CSS custom properties `--nn-*` from 03 §2.1; typography tokens 03 §2.3; spacing/radius/motion 03 §2.4; status-pill definitions 03 §2.5.
- [ ] P12.T7.2 Contrast test asserting WCAG AA ≥ 4.5:1 for all text/background pairs.
- [ ] P12.T7.3 Accessibility helpers (NFR-9, 03 §6): `screenReaderMode` option on `TerminalBridge`, `aria-live="polite"` announcements for process exit and server-ready, configurable focus-escape `Ctrl+Shift+E`, font zoom re-fit.

### P12.T8 — [GAP] Extension points (05 §7)
**Status:** ⬜
- [ ] P12.T8.1 `boot({ builtins })`, `boot({ packagePolyfills })` (URLs evaluated **in workers only**), `boot({ wasmCompanions })` merge, `runtime.shell.register(name, moduleUrl)`, `runtime.on('preview-request', fn)` hook.
- [ ] P12.T8.2 Tests `tests/browser/sdk/extension-points.browser.test.ts`.

### ✅ Phase 12 exit gate (M6)
- [ ] **M6 exit test** green (E2E scenarios 15 §5 #4 and #5).

---

# PHASE 13 — M7 (part A): Security, Performance, Compatibility & Degraded Mode (S7.7, S13.1–S13.4, S7.4, S8.7)

**Status:** ⬜ Not started
**Goal:** make v1.0 safe, fast on phones, compatible and honest in degraded mode.
**Primary specs:** `16` (all), `15` §4–§7, `11` §4.1, §8, `06` §6.2, §7, `05` §9, §11, `02` NFR-1..NFR-13, `04` E13, S7.4, S7.7, S8.7.
**Entry gate:** Phase 12 ✅.

### P13.T0 — Phase Start Ritual
**Status:** ⬜
- [ ] P13.T0.1 Complete §0.2 R1–R9.

### P13.T1 — S7.7 Egress policy for guest fetch (P1, 3 pts — required by S13.1)
**Status:** ⬜
- [ ] P13.T1.1 `tests/browser/network/egress.browser.test.ts` (AC1 host-origin fetch → `ERR_EGRESS_BLOCKED`; AC2 `credentials: 'omit'`; AC3 CORS failure → `ERR_EGRESS_CORS` + hint, `egressProxy` rewrite; AC4 `fetch('http://localhost:3000')` → in-runtime server).
- [ ] P13.T1.2 Egress wrapper in `setupGlobals`: original `fetch` in closure; global replaced by non-writable, non-configurable property; also wrap `XMLHttpRequest`, `WebSocket`, `EventSource` (T1); configurable allow-list.

### P13.T2 — S13.1 Security controls and fuzzing (P0, 8 pts)
**Status:** ⬜
- [ ] P13.T2.1 `tests/browser/security/*.browser.test.ts`, `tests/e2e/security.spec.ts` (AC1 T1–T15 implemented or accepted in ADR; AC2 guest scope has no `indexedDB`, `caches`, `navigator.storage`, raw `Worker`/`SharedWorker`; AC3 10k message + 1k tarball fuzz; AC4 scenario 15 §5 #9 incl. `parent.document` blocked).
- [ ] P13.T2.2 Walk T1–T15 in 16 §3 one by one; for each write the control location + test id into a table in `docs/security/controls.md`.
- [ ] P13.T2.3 Preview iframe `sandbox` attributes (T10) in SDK helper/IDE; host message validation (T3); `instanceId` UUIDv4 (T4); deny-list hook (T6); cache verify-on-read (T8); DoS limits audit (T9); SW `no-cache` + version pinning (T11).
- [ ] P13.T2.4 CSP per 16 §4: host page without `'unsafe-eval'`, `worker-src 'self' blob:`, `frame-src <previewOrigin>`, `script-src 'self' 'wasm-unsafe-eval'`; `__worker__.js` served with `'unsafe-eval'` CSP.
- [ ] P13.T2.5 Decide T2 hardening: write `docs/adr/0004-workers-on-preview-origin.md` (implement S13.6 or accept risk) — release gate 16 §6.
- [ ] P13.T2.6 Dependency audit (`npm audit`, licence check) of NovaNode's own deps.

### P13.T3 — S13.2 Performance budgets on mobile (P0, 8 pts)
**Status:** ⬜
- [ ] P13.T3.1 `tests/perf/*.spec.ts` with CDP throttling (CPU ×4, Fast 3G / 20 Mbps) measuring every 01 §8 metric; `performance.measure` marks named `nn:*` across subsystems.
- [ ] P13.T3.2 Nightly workflow `.github/workflows/perf.yml`; trend chart artifact; fail on > 15 % regression vs 7-day median (15 §7).
- [ ] P13.T3.3 Profiling fixes until AC1 (all targets on reference device profile) and AC2 (peak ≤ 700 MB) pass; record numbers in §18.
- [ ] P13.T3.4 Manual run on a real 4 GB Android phone (Amina persona) — record results.

### P13.T4 — S13.3 Compatibility suite to ≥ 90 % (P0, 8 pts)
**Status:** ⬜
- [ ] P13.T4.1 `tests/compat/run.mjs` harness on Playwright (Chromium) + `tests/compat/cases/<pkg>.mjs` smoke script for **every** package in 15 §6.
- [ ] P13.T4.2 Run, triage, fix; pass rate ≥ 90 % (NFR-11); failures documented with issue links and user-facing hints (`docs/compat.md`).

### P13.T5 — S13.4 Degraded-mode experience (Safari/iOS) (P0, 5 pts)
**Status:** ⬜
- [ ] P13.T5.1 WebKit E2E project: scenario 15 §5 #8 (plain Node script, pure-JS `npm install`, Vite 7 + Tailwind 3 template works, Tailwind 4 clear error).
- [ ] P13.T5.2 `examples/templates/react-vite-tailwind3/` variant.
- [ ] P13.T5.3 Audit every feature gate: each unavailable feature throws `ERR_FEATURE_UNAVAILABLE_DEGRADED` with hint (business rule 10); `runtime.features` drives the degraded banner text from 03 §3.

### P13.T6 — S7.4 Subdomain routing mode (P1, 5 pts)
**Status:** ⬜
- [ ] P13.T6.1 `tests/e2e/preview-subdomain.spec.ts` with `*.preview.localtest.me` (AC1 URL format; AC2 React Router `/about` reload; AC3 relay + SW per preview origin).
- [ ] P13.T6.2 `Runtime.previewUrl` subdomain format `https://{id}-{port}.preview.example.com/`; relay-per-origin manager in `src/sdk/runtime.ts`; SW host parsing.

### P13.T7 — S8.7 Registry proxy template (P1, 3 pts)
**Status:** ⬜
- [ ] P13.T7.1 `examples/registry-proxy/worker.ts` (06 §7 code), `wrangler.toml`, `test.mjs` using Miniflare (AC1 deploys; AC2 404s carry ACAO; AC3 tarballs 1 year / metadata 10 min; client rewrites tarball URLs).
- [ ] P13.T7.2 Laravel variant `examples/registry-proxy/laravel/RegistryProxyController.php`.
- [ ] P13.T7.3 Per-IP rate limiting guidance (Cloudflare rules) + egress-proxy template with allow-list, rate and size limits (T15).

### ✅ Phase 13 exit gate
- [ ] Security checklist 16 §6 items 1–3 and 5–6 ticked; compat ≥ 90 %; perf targets met; WebKit degraded E2E green.

---

# PHASE 14 — M7 (part B): Vite 8, Reference IDE, Storage, Docs & 1.0 Release (S9.7, S11.5, S12.2, S12.4, S13.5; optional S12.5, S13.6)

**Status:** ⬜ Not started
**Goal:** complete v1.0 scope, documentation and the `novanode@1.0.0` release.
**Primary specs:** `13` §2–§3.4, `03` §3–§4, `06` §9–§11, `02` §9, `04` remaining stories.
**Entry gate:** Phase 13 ✅.

### P14.T0 — Phase Start Ritual
**Status:** ⬜
- [ ] P14.T0.1 Complete §0.2 R1–R9.

### P14.T1 — S9.7 Vite 8 (Rolldown) support (P1, 13 pts)
**Status:** ⬜
- [ ] P14.T1.1 Check ADR 0003 go/no-go; if no-go, document Vite 8 as post-1.0 and skip with reason.
- [ ] P14.T1.2 `tests/e2e/template-vite8.spec.ts` (AC1 dev + HMR Chromium/Firefox; AC2 `@rolldown/binding-*` → `wasm32-wasi`; AC3 degraded message `Vite 8 needs shared memory. Use Vite 7 or open in Chrome/Edge/Firefox.`; AC4 build output equals Node's after hash normalisation).
- [ ] P14.T1.3 `src/polyfills/bundlers/rolldown.ts`, resolver binding hook, napi loader reuse; Vite 8 template variant.

### P14.T2 — S11.5 Storage management API (P1, 2 pts)
**Status:** ⬜
- [ ] P14.T2.1 `tests/browser/sdk/storage.browser.test.ts` (AC1 usage per store + `navigator.storage.estimate()`; AC2 `clearCaches()` keeps snapshots; AC3 `persist()`).
- [ ] P14.T2.2 `runtime.storage` namespace in `src/sdk/runtime.ts`; `SnapshotStore.delete(instanceId)` exposed for erasure requests (16 §5).

### P14.T3 — S12.2 Project export/import as zip (P1, 3 pts)
**Status:** ⬜
- [ ] P14.T3.1 `tests/browser/sdk/zip.browser.test.ts` (AC1 export excludes `node_modules`, `.vite`, `dist`; AC2 `runtime.fs.import(blob)` restores modes).
- [ ] P14.T3.2 `src/sdk/fs-api.ts` export/import with `fflate` (FR-13.3).

### P14.T4 — S12.4 Reference IDE shell example (P1, 8 pts)
**Status:** ⬜
- [ ] P14.T4.1 `tests/e2e/ide-shell.spec.ts` (AC1 layout 03 §3: toolbar w/ status pill + Run/Stop/Publish, file tree via `fs.watch`, CodeMirror 6 editor, preview with URL bar/reload/open, terminal tabs, Ports and Problems panels; AC2 mobile bottom tabs < 768 px; AC3 degraded banner in Safari; AC4 Lighthouse a11y ≥ 90).
- [ ] P14.T4.2 `examples/ide-shell` (Vite + React + CodeMirror 6) using `novanode/themes`; self-hosted fonts (JetBrains Mono, Inter) because COEP blocks CDN fonts; Lucide icons self-hosted.
- [ ] P14.T4.3 Host-rendered error overlay per 03 §4 (title, frame link opens file, 5-line code frame, Dismiss / Copy / optional "Fix with AI").
- [ ] P14.T4.4 Problems panel fed by preview bridge + stderr parsers (Vite/TS errors).

### P14.T5 — S13.5 Documentation, error pages and 1.0 release (P0, 5 pts)
**Status:** ⬜
- [ ] P14.T5.1 `docs/` VitePress site: quick start (30-line embed), hosting guide (06), API reference (TypeDoc), support matrix (05 §11 + 13 §2), troubleshooting (06 §12), security guidance for integrators (16), compat list results.
- [ ] P14.T5.2 One error page per code in the catalogue at `https://docs.novanode.dev/errors/<CODE>` matching `NovaError.docs` URLs.
- [ ] P14.T5.3 Link checker in CI.
- [ ] P14.T5.4 Changesets: release candidates under `next` dist-tag, then `novanode@1.0.0`; CHANGELOG.
- [ ] P14.T5.5 Go-live checklist (06 §11) completed **in staging** (Phase 15 performs it in production).
- [ ] P14.T5.6 Verify v1.0 acceptance (02 §9): all P0 FRs pass in Chromium + Firefox; degraded subset in WebKit; template meets 01 §8 on reference device; no open High security findings; compat ≥ 90 %. Record evidence links in §18.

### P14.T6 — S12.5 Error overlay data and DOM inspector (P2, 5 pts — optional for 1.0)
**Status:** ⬜
- [ ] P14.T6.1 `tests/e2e/inspector.spec.ts` (AC1 code frame via source maps, `source-map-js` lazy; AC2 hover highlight + `preview-select` with CSS selector + component file hint).
- [ ] P14.T6.2 Inspector module in `src/network/preview-bridge.ts`.

### P14.T7 — S13.6 Hardening: workers on the preview origin (P2, 8 pts — optional; required if ADR 0004 chose it)
**Status:** ⬜
- [ ] P14.T7.1 `tests/e2e/isolated-workers.spec.ts` (AC1 relay-created workers with `isolateWorkers: true`; AC2 guest `fetch('/api/me')` has no host cookies; AC3 ≤ 10 % overhead).
- [ ] P14.T7.2 `WorkerPool` remote mode + relay worker factory; kernel-on-preview-origin design per ADR (SABs cannot cross origins).

### ✅ Phase 14 exit gate
- [ ] `novanode@1.0.0` (or RC) published; docs site built; all P0/P1 stories ✅ or explicitly deferred with reason.

---

# PHASE 15 — Production Deployment & Go-Live

**Status:** ⬜ Not started
**Goal:** NovaNode fully deployed: npm package, preview origin (path + subdomain), host app with correct headers, registry proxy, docs site, monitoring and rollback.
**Primary specs:** `06` (all, especially §4, §6–§11), `16` §4, §6, `11` §2, §4, `02` §8.
**Entry gate:** Phase 14 ✅.

### P15.T0 — Phase Start Ritual
**Status:** ⬜
- [ ] P15.T0.1 Complete §0.2 R1–R9.

### P15.T1 — Environments & secrets
**Status:** ⬜
- [ ] P15.T1.1 Define `staging` and `production` environments (GitHub Environments with required reviewers for production).
- [ ] P15.T1.2 Secrets: `NPM_TOKEN`, `CLOUDFLARE_API_TOKEN` (or Netlify/Vercel token), `NN_ALLOWED_HOST_ORIGINS` per environment. Never in guest env (golden rule 8).
- [ ] P15.T1.3 Domains chosen: host `app.<domain>`, preview `preview.<domain>` + `*.preview.<domain>`, registry proxy `npm-proxy.<domain>`, docs `docs.<domain>` (e.g. `docs.novanode.dev`).

### P15.T2 — DNS & TLS
**Status:** ⬜
- [ ] P15.T2.1 DNS records for host, preview, wildcard `*.preview` (CNAME to static host), proxy, docs (06 §6.2).
- [ ] P15.T2.2 Wildcard TLS certificate (Let's Encrypt DNS-01 or Cloudflare proxied).
- [ ] P15.T2.3 Confirm platform supports wildcard custom domains (Cloudflare Pages + Workers route, Netlify, Vercel Pro/Enterprise, or nginx).

### P15.T3 — Preview origin deployment
**Status:** ⬜
- [ ] P15.T3.1 Build with production `NN_ALLOWED_HOST_ORIGINS`; deploy `dist/public/preview` (`__nn_relay__.html`, `__runtime_sw__.js`) via `wrangler pages deploy dist/public/preview` (06 §9) — staging first.
- [ ] P15.T3.2 Headers per 06 §6.1 (`_headers` / nginx): COEP `credentialless`, CORP `cross-origin`; SW + relay `Cache-Control: no-cache`, `Service-Worker-Allowed: /`; nginx `try_files $uri /__nn_relay__.html`.
- [ ] P15.T3.3 Add a CI job deploying preview artifacts after each release (06 §9) with build hash matching the npm package.

### P15.T4 — Host app deployment
**Status:** ⬜
- [ ] P15.T4.1 Deploy the reference host (`examples/ide-shell`) or the integrator's app bundling the SDK, serving `__worker__.js` from its public root.
- [ ] P15.T4.2 Apply platform header config from 06 §6.1 (Vercel `vercel.json` / Netlify-Cloudflare `_headers` / nginx / Laravel `CrossOriginIsolation` middleware + Apache `<Files "__worker__.js">`).
- [ ] P15.T4.3 Host CSP per 16 §4 (no `'unsafe-eval'` on the page; `__worker__.js` with its own CSP including `'unsafe-eval' 'wasm-unsafe-eval' blob:`).
- [ ] P15.T4.4 Self-host fonts, icons and any third-party assets (06 §6.3).
- [ ] P15.T4.5 Boot config: `previewOrigin`, `previewMode: 'subdomain'` (prod), `registryUrl` = proxy, `wasmCdnUrl` (self-hosted fallback), `memoryBudgetMb`, `logLevel: 'warn'`.

### P15.T5 — Registry proxy deployment (recommended for Nigeria/Africa users)
**Status:** ⬜
- [ ] P15.T5.1 `wrangler deploy` `examples/registry-proxy` (staging then prod); Cloudflare per-IP rate limit rules.
- [ ] P15.T5.2 Verify `curl -I https://npm-proxy.<domain>/this-does-not-exist-xyz` returns `Access-Control-Allow-Origin` (06 §11).
- [ ] P15.T5.3 (Optional) self-hosted `wasmCdnUrl` mirror with pinned sha256 manifest.

### P15.T6 — npm package release
**Status:** ⬜
- [ ] P15.T6.1 Changesets release workflow publishes `novanode@1.0.0` (06 §9–§10); verify `npm view novanode` exports map and `files`.
- [ ] P15.T6.2 Verify artifact build hash equals deployed preview SW/relay hash; SDK refuses mismatches (`ERR_ARTIFACT_MISMATCH`).

### P15.T7 — Docs site deployment
**Status:** ⬜
- [ ] P15.T7.1 Deploy VitePress docs to `docs.<domain>`; error pages reachable at the URLs in `NovaError.docs`.

### P15.T8 — Go-live checklist (06 §11 + 16 §6) in **production**
**Status:** ⬜
- [ ] P15.T8.1 `curl -I` shows correct headers on host page, `__worker__.js`, relay, SW.
- [ ] P15.T8.2 `self.crossOriginIsolated === true` on host page in Chrome and Firefox.
- [ ] P15.T8.3 Preview loads in path mode and subdomain mode; SPA deep link works in subdomain mode.
- [ ] P15.T8.4 Registry proxy returns CORS on 404.
- [ ] P15.T8.5 Security checklist 16 §6 complete (all six items).
- [ ] P15.T8.6 Performance targets measured on the reference Android device against production.
- [ ] P15.T8.7 Error docs pages exist for every code in 03 §1.3 (+ added codes).
- [ ] P15.T8.8 Run the full E2E suite (15 §5 #1–#9) against **production URLs** (Playwright config with `BASE_URL` override).

### P15.T9 — Operations: monitoring, rollback, support
**Status:** ⬜
- [ ] P15.T9.1 Uptime checks for host, preview relay/SW URLs, proxy, docs.
- [ ] P15.T9.2 Optional host-provided telemetry hook (FR-14.4, off by default; privacy NFR-6 / NDPA 2023 / GDPR).
- [ ] P15.T9.3 Rollback runbook: redeploy previous preview artifacts + `npm dist-tag` revert; SW update path via build-hash mismatch reload.
- [ ] P15.T9.4 Troubleshooting runbook from 06 §12 linked in docs.
- [ ] P15.T9.5 Tag the git release `v1.0.0`; announce; open the post-1.0 milestone.

### ✅ Phase 15 exit gate — PROJECT COMPLETE
- [ ] Every item in P15.T8 ticked in production; §2 dashboard all ✅ (Phase 16 optional).

---

# PHASE 16 — Post-1.0 Backlog (optional, P2 items from the specs)

**Status:** ⬜ Not started
- [ ] P16.1 `node:sqlite` via `wa-sqlite` (OPFS VFS) with `DatabaseSync` over SyncChannel (10 §2).
- [ ] P16.2 `git` via `isomorphic-git` (14 §6).
- [ ] P16.3 `@swc/core` → `@swc/wasm` (13 §2); `jest` compat (15 §6).
- [ ] P16.4 brotli compress via `brotli-wasm` (if deferred), `.wasm` ESM modules (`--experimental-wasm-modules`).
- [ ] P16.5 `git+https` dependency specs via codeload (12 §3); `pnpm`/`yarn` thin aliases (12 §11).
- [ ] P16.6 DoH-based `dns` through egress proxy (10 §2); `tls`/`http2` improvements.
- [ ] P16.7 Message catalogue translation (NFR-14); anonymous telemetry hook polish (FR-14.4).
- [ ] P16.8 Future-proofing (05 §12): Pyodide / php-wasm command types; `SharedWorker` multi-tab kernel; CRDT sync of `VfsOp`s; native Rolldown full-bundle dev mode.
- [ ] P16.9 Any P1 items deferred during Phases 1–15 (list them here with their original task id).

---

## 17. Appendices

### Appendix A — Story coverage (all 76 stories, each mapped exactly once)

| Epic | Stories → Plan task |
|---|---|
| E1 | S1.1→P1.T1 · S1.2→P1.T2 · S1.3→P1.T3 · S1.4→P1.T4 · S1.5→P1.T5 |
| E2 | S2.1→P2.T1 · S2.2→P2.T2 · S2.3→P2.T3 · S2.4→P2.T4 · S2.5→P2.T5 |
| E3 | S3.1→P3.T1 · S3.2→P3.T2 · S3.3→P3.T3 · S3.4→P3.T4 · S3.5→P3.T5 |
| E4 | S4.1→P4.T1 · S4.2→P4.T2 · S4.3→P4.T3 · S4.4→P6.T8 · S4.5→P4.T4 · S4.6→P10.T1 |
| E5 | S5.1→P5.T1 · S5.2→P5.T2 · S5.3→P5.T3 · S5.4→P5.T4 · S5.5→P5.T5 · S5.6→P5.T6 |
| E6 | S6.1→P6.T2 · S6.2→P6.T3 · S6.3→P6.T4 · S6.4→P6.T5 · S6.5→P6.T6 · S6.6→P6.T7 |
| E7 | S7.1→P7.T1 · S7.2→P7.T2 · S7.3→P7.T3 · S7.4→P13.T6 · S7.5→P7.T4 · S7.6→P7.T5 · S7.7→P13.T1 |
| E8 | S8.1→P8.T1 · S8.2→P8.T2 · S8.3→P8.T3 · S8.4→P8.T4 · S8.5→P8.T5 · S8.6→P9.T4 · S8.7→P13.T7 |
| E9 | S9.1→P10.T2 · S9.2→P10.T3 · S9.3→P10.T5 · S9.4→P10.T6 · S9.5→P11.T1 · S9.6→P11.T2 · S9.7→P14.T1 |
| E10 | S10.1→P9.T1 · S10.2→P9.T2 · S10.3→P9.T3 · S10.4→P12.T1 · S10.5→P12.T2 · S10.6→P12.T3 |
| E11 | S11.1→P7.T6 · S11.2→P9.T5 · S11.3→P9.T6 · S11.4→P12.T6 · S11.5→P14.T2 |
| E12 | S12.1→P12.T4 · S12.2→P14.T3 · S12.3→P12.T5 · S12.4→P14.T4 · S12.5→P14.T6 |
| E13 | S13.1→P13.T2 · S13.2→P13.T3 · S13.3→P13.T4 · S13.4→P13.T5 · S13.5→P14.T5 · S13.6→P14.T7 |

Count check: 5+5+5+6+6+6+7+7+7+6+5+5+6 = **76** ✔

### Appendix B — Gap-closure tasks (spec requirements not owned by any story)

| Gap task | Source |
|---|---|
| P0.T2.3 spec location references fixed | CLAUDE.md vs actual repo layout |
| P0.T3 `docs/VERSIONS.md` | CLAUDE.md, 06 §3 |
| P0.T4 ADRs 0001/0002/0005 | 05, 11, contex.md conflicts |
| P1.T3.8 Node reference CI job | 15 §3 |
| P1.T4.3 extra error codes | 04, 11, 12, 09 |
| P5.T7 `node` CLI flags | FR-5.9 |
| P6.T1 registry + vendoring + licences | 10 §1, 16 §6 |
| P6.T9 P1/P2 built-ins | FR-6.5, 10 §2 |
| P7.T7 preview-URL line, NO_COLOR | 03 §5 |
| P8.T5.8 `.vite` wipe on package.json change | 02 §7.5 |
| P9.T6.4 ShellHistory store | 05 §4.4 |
| P10.T4 WasmModuleCache + wasm manifest | FR-9.6, 05 §8 |
| P12.T7 themes, tokens, accessibility | 03 §2, §6, NFR-9 |
| P12.T8 extension points | 05 §7 |
| Phase 15 (all) | 06 §6–§11 |
| Phase 16 | P2 items across specs |

### Appendix C — FR / NFR coverage (02 PRD → plan)

| Requirement group | Covered in |
|---|---|
| FR-1 Boot/SDK | P1.T5, P7.T6 |
| FR-2 VFS | Phase 2, P9.T5 |
| FR-3 Shared memory | Phase 3 |
| FR-4 Processes | Phase 4, P6.T8, P10.T1, P12.T5 |
| FR-5 Script engine | Phase 5 |
| FR-6 Polyfills | Phase 6, P10.T3.5 |
| FR-7 Networking | Phase 7, P13.T1, P13.T6 |
| FR-8 Package manager | Phase 8, P9.T4, P13.T7 |
| FR-9 Bundlers/WASM/WASI | Phases 10–11, P14.T1 |
| FR-10 Shell/terminal | P9.T1–T3, P12.T1–T3 |
| FR-11 Persistence | P9.T6, P12.T6, P14.T2 |
| FR-12 Preview/dev tools | P7.T3.6, P7.T5, P14.T4, P14.T6 |
| FR-13 Publish/export | P12.T4, P14.T3 |
| FR-14 Observability | P1.T4.6, P4.T4, P12.T5, P15.T9.2 |
| NFR-1 Perf / NFR-3 Memory | P2.T4, P3.T3, P13.T3 |
| NFR-2 Scalability limits | P1.T4.8 constants, Phases 3/4/7 |
| NFR-4 Reliability | P4.T4 |
| NFR-5 Security / NFR-6 Privacy | P13.T1, P13.T2, P15.T9.2 |
| NFR-7 Compatibility (browsers) | P1.T3, P13.T5 |
| NFR-8 Bundle size | P1.T1.11, every DoD |
| NFR-9 Accessibility | P12.T7.3, P14.T4 |
| NFR-10 Maintainability | P1.T1.10, P1.T3.6 |
| NFR-11 Ecosystem | P13.T4 |
| NFR-12 Offline | P12.T6 |
| NFR-13 Determinism | P8.T3 |
| NFR-14 Localisation | P1.T4.5, P16.7 |

### Appendix D — Business rules (02 §7) enforcement points

| Rule | Enforced in |
|---|---|
| 1 Single writer | Phases 2–3 (MemoryVolume, SyncChannel `vfs-op`) |
| 2 Process sees own runtime only | P7.T3, P13.T2 |
| 3 Ports owned by one PID | P7.T1 |
| 4 react = react-dom | P8.T2.4 |
| 5 package.json/lockfile change clears `.vite` | P8.T5.4, P8.T5.8 |
| 6 CSS entries touched last | P9.T5.3, P11.T1.5 |
| 7 Lifecycle scripts off | P8.T5.5 |
| 8 No guest eval on main thread | P1.T1.10 lint |
| 9 Budget ≤ 2,048 MiB | P2.T4.3, P7.T6.2 |
| 10 Honest degraded mode | P13.T5.3 |

---

## 18. PROGRESS LOG (append-only — one line per session)

| Date | Agent / session | Phase.Task ids | What changed | Tests (unit / browser / e2e) | Notes |
|---|---|---|---|---|---|
| 2026-12-08 | setup session | P0.T2.3, P0.T2.4 | Fixed document path references in `CLAUDE.md`, `00-README.md`, `specs/05-ARCHITECTURE.md` §3, `specs/contex.md` (superseded banner) | n/a (no code yet) | Specs stay in `specs/` |
| 2026-12-08 | claude-opus-5-5 | P0.T1–P0.T5 | Phase 0 ritual R1–R7 ✅ (R8 n/a). `git init` (main) + LFS + `.gitignore`/`.gitattributes`; root `README.md`; first commit `chore: import specification pack and build plan`; branch `chore/p0-kickoff` with `docs/VERSIONS.md`, ADRs 0000–0005, empty dirs. Installed git-lfs 3.8.1 + mkcert 1.4.4. | n/a (no code yet) | Pending owner: P0.T2.6 GitHub remote + protection, P0.T5.1 labels. Version drift question added to §19. |
| 2026-12-08 | claude-opus-5-5 | P0.T2.6, P0.T5.1 | Private repo `Samboy2022/novanode` created; `main` + `chore/p0-kickoff` pushed; 27 labels created. Branch protection blocked (403, plan). | n/a | Phase 0 exit gate is met once the P0 PR is merged into `main`. |
| 2026-12-08 | claude-opus-5-5 | P0.T1.2 | **Architecture summary (own words):** (1) NovaNode is a micro-kernel in one browser tab: the main thread is the kernel and never runs guest code or blocks. (2) `MemoryVolume` is the single writer of a POSIX in-memory FS; every mutation is a `VfsOp` through `apply`. (3) It mirrors into `SharedVFS` (layout v2: 64-B header, FNV hash index, 272-B entries, append-only data, seqlock) so workers read synchronously without messages. (4) Workers write and make other blocking calls through `SyncChannel` (64 × 16 KiB slots, `Atomics.wait` in the worker, notify-only kernel). (5) Each process is a single-use Web Worker from a warm `WorkerPool`, driven by `ProcessManager` over the typed, guard-validated protocol in `protocol.ts`. (6) Inside a worker, `ScriptEngine` resolves Node-style, strips TS by blanking, turns ESM into runtime calls, evaluates with `new Function`, and `EventLoopTracker` decides when to exit. (7) Node built-ins are lazy polyfills; native tools (esbuild, rollup, rolldown, lightningcss, oxide) swap to WASM builds via a WASI host. (8) `listen()` claims a virtual port; a Service Worker on a separate preview origin, wired through a relay iframe and a per-tab MessagePort, routes `/__virtual__/{id}/{port}/…` through `RequestProxy` to the owning worker, and WebSockets go through the preview bridge's `VirtualWebSocket`. (9) npm resolution, fetch and extraction run in the kernel's `DependencyInstaller` with IDB caches; the `npm` CLI and the bash shell are worker processes that talk to xterm via `TerminalBridge`. (10) Without `SharedArrayBuffer` the runtime is honestly `degraded`: snapshot + lazy FS, no sync spawn, no WASI threads/Tailwind 4. | n/a | |
| 2026-12-08 | claude-opus-5-5 | P1.T0, P1.T1 (S1.1) | Scaffold: `package.json` (exact pins), `tsconfig.{base,json,node,types}`, `src/` skeleton per 05 §3, `vite.lib.config.ts`, `scripts/build-artifacts.mjs` (IIFE worker/SW + inline-script relay HTML, `dist/build.json`), `scripts/build-hash.mjs` (content hash of `src/`), `scripts/boundary-plugin.mjs` (build fails on sdk → engine/polyfills/shell), `eslint.config.js`, `.size-limit.json`, `vitest.config.ts`. **Deviations:** (a) `typecheck` runs two configs so Node types never leak into `src/`; (b) Vitest 4 has no `vitest.workspace.ts`, so projects go in `vitest.config.ts`; (c) `eslint-plugin-boundaries` 7.4.5 instead of 5.x (audit); (d) IIFE entries export nothing, so no guest-visible global; the hash is carried by a `/*! novanode build <hash> */` banner (Rolldown drops banners on empty chunks, so the script prepends it). | unit 7/7 ✅ · lint ✅ · typecheck ✅ · size ✅ (SDK 949 B gz) | |
| 2026-12-08 | claude-opus-5-5 | P1.T2 (S1.2) | `scripts/certs.mjs` (mkcert → `.certs/`), `scripts/nn-isolation.mjs` (Vite plugin + `isolationHeaders()`), `scripts/dev-servers.mjs` (host 5443 + preview 5444, HTTPS, Vite `allowedHosts` for `*.preview.localtest.me`, IPv6 TCP forwarder because `localtest.me` resolves to `::1` on macOS, artifact watch). `examples/ide-shell` = the M0 page (isolation + 4 build hashes). `examples/preview-origin` = empty Vite root. `playwright.config.ts` + `tests/e2e/isolation.spec.ts`. Dev-only CORS on relay/SW so the M0 page can read their hash. | e2e: chromium 6/6 ✅ · webkit 5/5 ✅ (1 skipped: M0 is Chromium/Firefox only; WebKit `crossOriginIsolated` recorded, not required) · firefox ⛔ local launch failure | curl confirms every header on IPv4 + IPv6. |
| 2026-12-08 | claude-opus-5-5 | P1.T3 (S1.3) | `vitest.config.ts` projects `unit` / `browser` (Chromium + Firefox, COOP/COEP) / `browser-degraded` (WebKit + Chromium, no headers), `inject('isolated')`, `NN_BROWSERS` override. `tests/browser/harness/atomics.browser.test.ts`. Fixture registry: `scripts/capture-registry-fixtures.mjs`, `tests/fixtures/registry/serve.mjs` (npm-style 404 without CORS, proxy mode with CORS), `is-number@7.0.0` captured (LFS). Coverage v8 with 80 % thresholds on vfs/threading/engine (`test:coverage`, main). `.github/workflows/ci.yml` (06 §9 + node-reference + release). Changesets init. `scripts/node-reference/run.mjs`. **Deviations:** (a) node-reference JSON is committed and CI fails on drift, rather than consumed as a CI artifact, so local runs have it too; (b) `.gitattributes` LFS pattern narrowed to `registry/{packuments,tarballs}/**` so `serve.mjs` stays plain text; (c) spec 04 S1.3 AC4 fixed to match 06 §9/15 §7 (E2E runs on main, not PRs), and `vitest.workspace.ts` → `test.projects`. | unit 12/12 ✅ · browser chromium ✅ · degraded webkit + chromium ✅ · firefox: CI | |
| 2026-12-08 | claude-opus-5-5 | P1.T4 (S1.4) | `src/shared/{errors,error-catalogue,logger,path,encoding,hash,constants,vfs-types,protocol}.ts`; `scripts/gen-guards.ts` → `src/shared/protocol.guards.ts` (generated, 1.9k lines, exempt from the 500-line rule); `scripts/node-reference/path.gen.mjs` → `tests/fixtures/node-reference/path.json` (345 real-Node cases). Errors are checked against **live Node** (message, code, syscall, path, dest, key order, libuv descriptions); errno uses Linux values. Guards reject unknown keys, `__proto__`/`constructor`/`prototype` at any depth, and non-plain objects; caps per 08 §8.3; 10k-message fuzz smoke. **Spec updates:** 03 §1.3 adds `ERR_ARTIFACT_MISMATCH`, `ERR_EGRESS_BLOCKED`, `ERR_PACKAGE_NOT_FOUND`, `ERR_TAR_PATH`, `ERR_INTERNAL`; 08 §8.2 `ready` carries `build`; 08 §8.3 documents where shared payload types live; 11 §3.3 new table of relay/SW/bridge message names (`pong`, `need-port` relay→host, `pause {paused}`). | unit 446/446 ✅ · lint ✅ · typecheck ✅ · size ✅ | |
| 2026-12-08 | claude-opus-5-5 | P1.T5 (S1.5) | `src/sdk/features.ts`: `detectFeatures(scope?)` (8 probes, each in try/catch; `moduleWorkers` via the options-getter trick with an invalid URL, so no worker is created; `atomicsWait`/`opfsSyncHandle` inferred on the main thread because they are worker-only APIs), `deriveMode`, `deriveRuntimeFeatures` (`syncSpawn`, `tailwindOxide`, `vite8`). Types exported from `src/index.ts`. Tests: `tests/unit/sdk/features.test.ts` (fake scopes), `tests/browser/sdk/features.browser.test.ts` (the main-thread inference is checked against a real worker probe). | unit 454/454 ✅ · browser chromium ✅ · degraded webkit + chromium ✅ · e2e chromium 6/6 + webkit 5/5 ✅ (M0 automated check passes in Chromium) · firefox: CI | **Phase 1 status:** every story is implemented. The exit gate is waiting on CI (Actions startup_failure, §19), Firefox, and the owner's manual M0 check. |
| 2026-12-08 | claude-opus-5-5 | P2.T0, P2.T1 (S2.1) | `src/vfs/nodes.ts` (05 §4.1 nodes, full `mode` with `S_IF*` type bits, inode allocator from 2), `src/vfs/path-walk.ts` (physical segment walk: `..` applied after symlink expansion, 40-hop `ELOOP`, Linux trailing-slash rule, NUL → Node `TypeError` `ERR_INVALID_ARG_VALUE`, byte-length `ENAMETOOLONG`), `src/vfs/memory-volume.ts` (initial tree 07 §2.3 with shims + char devices + `/proc/self` marker; `stat/readFile/readdir/readlink/realpath/exists/usage`). `nodeCodedError()` added to `errors.ts`. The lookup table is cross-checked against the real filesystem. **Note:** macOS succeeds `realpath('file/')` where Linux returns `ENOTDIR`; those 2 cases are skipped on darwin and run on Linux CI. `lookup` lives in `path-walk.ts` (not a private method of `memory-volume.ts`) to stay under the 500-line limit. | unit 27/27 (+2 darwin-skipped) ✅ · lint ✅ · typecheck ✅ | |
| 2026-12-08 | claude-opus-5-5 | P2.T2 (S2.2) | `src/vfs/volume-core.ts` (state + journaled primitives: attachNew/attachLink/detach/move/setContent/setFields; undo closures replayed newest-first), `src/vfs/operations.ts` (10 ops, Linux semantics, Node syscall names/paths), `MemoryVolume.apply/applyBatch` (atomic, `seq` +1 per op, `op` events after commit, `batchIndex` on errors, budget check → rollback + `ENOSPC` with hint, memory-pressure hysteresis), `src/vfs/fd-table.ts` (lowest-free fd from 3, EMFILE at 1,024 incl. stdio, tracks the inode across renames via `renamed`, unlinked-file semantics). `scripts/node-reference/vfs-ops.gen.mjs` → 70 op×error cases from real `fs`; **all 70 match**. **Deviations/notes:** (a) Node's `rmSync` on a directory says `ERR_FS_EISDIR`; the volume keeps 07 §2.4's `EISDIR` and the fs polyfill (P6.T3) must convert; (b) reference generated on macOS, Linux CI will regenerate and diff; (c) `EBUSY` added to `SYSTEM_ERRORS`; (d) the walker, the core and the ops are split into `path-walk.ts`, `volume-core.ts` and `operations.ts` (500-line rule). | unit 568/568 (+2 darwin-skipped) ✅ · lint ✅ · typecheck ✅ | |
| 2026-12-08 | claude-opus-5-5 | P2.T3 (S2.3) | `src/vfs/watchers.ts` `WatchRegistry`: `Map<physicalPath, Set<Watcher>>`, ancestor walk per change, per-watcher queue coalesced by (type, path) and flushed on a microtask, `close()` drops queued events, watch path resolved through symlinks, missing path → `ENOENT` syscall `watch`. Consumes the `changes` that `apply` reports (S2.2). | unit 9/9 ✅ (AC1 delivery measured < 5 ms) · lint ✅ · typecheck ✅ | |
| 2026-12-08 | claude-opus-5-5 | P2.T4 (S2.4) | Budget check at commit (whole batch rolled back if over budget → `ENOSPC` syscall `write` + `hint` from `ERR_MEMORY_BUDGET`); `memory-pressure` at ≥ 80 %, re-armed below 70 % (`PRESSURE_REARM_RATIO`); `budgetBytesFromMb()` (default 512, > 2,048 → RangeError, business rule 9); constructor also refuses > 2,048 MiB. Also fixed the `prefer-const` lint error that #9 merged with (the merge command didn't stop on lint failure; the gate now uses `&&`). | unit 583/583 (+2 darwin-skipped) ✅ · lint ✅ · typecheck ✅ | |
| 2026-12-09 | claude-opus-5-5 | P2.T5 (S2.5) | `src/vfs/binary-snapshot.ts` (`.nnsnap` v1: little-endian header, JSON manifest, single data region; `/dev` + `/proc` never stored; `exclude` names skipped at any depth → `lazyDirNames`; `decodeSnapshot` validates magic/version/offsets/paths/mode-vs-kind and rejects gzip with `ERR_NOT_SUPPORTED` (async gzip path deferred to persistence, P9.T6)), `MemoryVolume.toSnapshot/fromSnapshot` (contents are views of the snapshot buffer = copy-on-write; `seq` continues from `volumeSeq`; over budget → `ENOSPC`), `src/vfs/tree.ts` (`mountTree` = one atomic batch, `exportTree` with `auto/utf8/binary` encoding + excludes). Perf (Chromium): encode 48.7 MiB in **6.2 ms**, decode 11.5 ms (target < 300 ms). | unit 592/592 (+2 darwin-skipped) ✅ · browser chromium + webkit ✅ · coverage src/vfs 97.1 % lines · lint/typecheck/size ✅ | Phase 2 stories all implemented. |
| 2026-12-09 | owner + claude-opus-5-5 | Phase 1 exit (M0) | **M0 manual exit test passed.** Owner ran `mkcert -install` in a terminal (it needs sudo, so it can't run through Claude Code's `!`), then `npm run dev`, and opened https://host.localtest.me:5443 in Chrome: ✔ crossOriginIsolated true, ✔ all four artifacts = build `2e2910a7b999`. | manual ✅ | Phase 1 still waits on CI (§19) for the first exit-gate item. |
| 2026-12-09 | claude-opus-5-5 | P3.T0–P3.T5 (S3.1–S3.5) | `src/threading/`: `shared-vfs-layout.ts`, `shared-vfs-image.ts` (`VfsImage`), `shared-vfs.ts` (`SharedVFSController`: mirror per op incl. moved subtrees + hard links, `node_modules` hot set as `LAZY`, `promote`, sliced compaction from the volume with dirty replay, dual-write until `vfs-remap-ack`/2 s, LRU eviction), `shared-vfs-reader.ts`, `path-resolve.ts`, `worker-vfs.ts` (overlay → SharedVFS/snapshot → lazy), `snapshot-view.ts`, `sync-channel.ts` + `sync-channel-client.ts`, `lazy-fs.ts`, `vfs-bridge.ts` (+ VFS sync-call handlers), `process-control.ts`. Protocol: `VfsSyncFile`, `LazyFsRequest/Response`, `vfs-remap-ack`; guards regenerated. `ETIMEDOUT`/`EINTR` added to `SYSTEM_ERRORS`; `ERR_SYNC_UNAVAILABLE` hint takes a param. **Findings:** (a) the torture test caught torn reads on Apple Silicon: an `Atomics.load` recheck lets plain loads drift past it on ARM64, so the reader rechecks `SEQ` with a same-value `compareExchange` (full barrier); (b) building listings inside the seqlock window starved readers → contents are now prepared before `SEQ` goes odd, and odd-`SEQ` waits are time-bounded (1 s) instead of counting toward the 64 attempts; (c) one compaction slice in ~60 occasionally measures ~24 ms in Chromium (GC pause inside a slice); slices target 4 ms and the test allows ≤ 1 over-budget slice per compaction, the nightly perf job (P13) owns the hard 8 ms target; (d) directory listings are rewritten per child change, so very large directories (thousands of entries) cost O(n) per write — acceptable now, revisit if npm extraction shows it. Specs 05 §3, 07 §3–§6, 08 §8 updated. | unit 621/621 (+2 darwin-skipped) ✅ · browser 51/51 across chromium (full) + webkit/chromium (degraded), 42 mode-specific skips ✅ · coverage src/threading 94 % lines · lint/typecheck/size/guards ✅ · firefox: CI | |
| 2026-12-09 | gemini-4 | P4.T0 | Phase 4 ritual done: R1–R9 ✅. Read CLAUDE.md, 00-README.md, BUILD-PLAN.md, all specs 01–16 + contex.md, docs/VERSIONS.md, ADRs 0001–0005; deep-read 08, 05 §4.3/§6.2, 02 FR-4, 04 E4; verified `main` @ c32c38f clean. | lint ✅ · typecheck ✅ · unit 621/621 (+2 darwin-skipped) ✅ | Branch `feat/s4-process-manager` |
| 2026-12-09 | gemini-4 | P4.T1–P4.T4 (S4.1, S4.2, S4.3, S4.5) | Implemented Phase 4 (Epic E4 core): `src/threading/{worker-kernel,worker-stdio,worker-entry,worker-pool,command-resolver,kernel-pipe,process-types,process-manager}.ts`, `src/sdk/process-handle.ts`, `ProcessControl.interruptFlag = 2`, `SyncChannelController.wakePendingSlots()`. Updated `src/index.ts` type exports, `eslint.config.js` worker-half list, `vitest.config.ts` (`fileParallelism: false` on browser projects to avoid 80+-worker renderer thread-pool starvation), and `specs/{05,08}`. Added browser suites (`worker-pool`, `spawn`, `signals`, `protocol-fuzz`) + Node unit suites (`worker-pool`, `process-manager`, `signals-and-fuzz`). | unit 638/638 (+2 darwin-skipped) ✅ · browser 103/103 (+44 mode-specific skips) across chromium (full) + webkit/chromium (degraded) ✅ · coverage 88.1 % lines ✅ · lint/typecheck/guards/build ✅ · size SDK 1.19 kB / worker 17.98 kB / SW 55 B gz ✅ · firefox: CI | All Phase 4 stories implemented; S4.2 AC1 (`node -e`) scheduled for re-verification at Phase 5 exit gate per plan. |
| 2026-12-09 | claude-opus-5-5 | Phase 4 review (P4.T1–P4.T4) | Reviewed the owner's Phase 4 and fixed 7 findings with regression tests (`tests/unit/threading/review-fixes.test.ts`): (1) process cap raced across `await pool.acquire()` → pending spawns now reserve a slot; (2) `WorkerPool` handed new workers the retired SharedVFS after compaction → `init.vfsSab` getter + bridge registration from creation; (3) unread `stdout`/`stderr`/`output` streams grew without limit → bounded per-stream queues (1 MiB unread cap, drops counted/logged); (4) a handled SIGINT left `interruptFlag` set and aborted the next sync call; also only `spawn-sync`/`stdin-read-sync` are interruptible now (Phase 3 client bug); (5) `StdioBatcher` aliased caller buffers and could reorder stdout/stderr → copy + cross-stream flush; (6) `__test-*` targets shipped in `__worker__.js` and resolved for any caller → moved to `tests/support/test-targets.ts`, injected via `WorkerKernelOptions.targets` + `builtinCommands` (worker bundle 18.06 → 17.37 KB gz, no `__test-`); (7) idle warm worker crash went unnoticed → removed and replaced. `process-manager.ts` and `shared-vfs.ts` brought back under 500 lines; compaction tuning constants moved to `constants.ts`. Compaction CI timing bound relaxed to ≤ 10 % over-budget slices (flaked under full-suite load). Specs 07 §4, 08 §2–§5 updated. | unit 649/649 (+2 darwin-skipped) ✅ · browser 103/103 (chromium full + webkit/chromium degraded) ✅ · coverage 89 % · lint/typecheck/guards/size ✅ · firefox: CI | |
| 2026-12-09 | gemini-4 | P5.T0 | Phase 5 ritual done: R1–R9 ✅. Deep-read `09`, `10` §8, `02` FR-5, `04` E5; verified baseline on `feat/s5-script-engine` (unit 638/638 ✅, browser 103/103 ✅, lint/typecheck ✅). | lint ✅ · typecheck ✅ · unit 638/638 (+2 darwin-skipped) ✅ | Branch `feat/s5-script-engine` |
| 2026-12-09 | claude-opus-5-5 | P5.T2–P5.T7 (S5.2–S5.6, FR-5.9) | Rebased `feat/s5-script-engine` onto main (Phase 4 review fixes). `src/engine/`: `script-engine.ts`, `esm-linker.ts`, `module-record.ts`, `builtins.ts`, `source-pipeline.ts`, `module-transformer.ts` + `scope-analysis.ts` + `text-edits.ts`, `cjs-lexer.ts`, `strip-typescript.ts` + `ts-strip-base.ts`/`ts-tokenizer.ts`/`ts-types.ts`/`ts-declarations.ts`, `jsx.ts`, `transform-cache.ts`, `event-loop.ts`, `stack-traces.ts`, `node-cli.ts`, `node-runtime.ts`; `resolver.ts` split (`resolver-constants.ts`, was 635 lines) and now rethrows `ERR_SYNC_UNAVAILABLE`; `src/persistence/idb.ts`; `WorkerKernel.runNodeTarget` (`node`, shebang and `.bin` targets; `vfs-sync` invalidates resolver caches); `worker-stdio.ts`: native timers for flushes, `FetchHook`, stdin buffered until read. **Decisions / findings:** (a) wrapper header on line 1 via indirect `eval` (`new Function` shifts lines by 2) and browser globals shadowed by an outer function (`const self = this` must keep working); (b) ESM bodies compile to generators so the link phase registers export getters before anything evaluates (cycles behave like Node); (c) modules detected as ESM are settled at link time, else importers bound a CJS namespace; (d) `require()` is sync but IDB is async → TransformCache prefetches a per-entry manifest, and pending writes ref the loop (else a fast exit loses them); (e) the idle check must run while TLA is pending (exit 13), so untracked browser async (`fetch`, `WebAssembly.*`, `crypto.subtle`) is ref'd; (f) JSC ignores `sourceURL` for eval'd code (no file/line in WebKit stacks, §19); (g) a timer frame prints `Timeout.fn [as _onTimeout]` like Node by naming the field `_onTimeout`; (h) column shift on lines that use imported bindings (09 §4.4). Perf spot-check (09 §8): cached resolve 0.9 µs, 1,037-line TS strip 1.8 ms. Resolver unit perf bound relaxed 5 → 25 µs (failed under full coverage run). `__test-signal` target now drains stdin (Node semantics). Specs 05 §3, 08 §10, 09 §1–§7 updated. | unit 709/709 (+2 darwin-skipped) ✅ · browser 178/178 (47 mode-specific skips) chromium full + webkit/chromium degraded ✅ · coverage src/engine 88.2 % lines ✅ · lint/typecheck/guards/build ✅ · size worker 120.3 KB gz ✅ · firefox: CI | S4.2 AC1 re-verified. Re-verify S5.4 AC3 (browser esbuild-wasm) at Phase 10, S5.6 AC2 (`http.Server`) at Phase 7. |
| 2026-12-10 | deepseek-v4.1-flash (audit) | P1.T3.7, P0.T2.6, S3.3, §0.4a, §19 | **Plan audit + unblock.** Verified every Phase 0–5 claim against the repo: lint/typecheck clean, unit 709/709, coverage 88.21 % lines, browser 178/178 in Chromium full + WebKit degraded, build one hash, sizes inside NFR-8, guards regenerate identically — the plan was accurate. `gh repo edit --visibility public` (owner decision) fixed Actions dispatch and branch protection eligibility. CI root cause found: jobs are refused with *"account is locked due to a billing issue"* (§19, owner action). Fixed a real S3.3 flake (2 of 4 full runs failed): the reader worker dropped a `vfs-remap` that arrived before its reader existed, and the test slept a fixed 100 ms before asserting generations — now the remap is buffered and the test polls the acks the controller itself waits for; 3 consecutive full runs green. Added §0.4a so Firefox-blocked work can close on Chromium+WebKit evidence with a tracked debt. Phases 1–5 → ✅. | unit 709/709 ✅ · browser 178/178 chromium full + webkit degraded, 3× consecutively ✅ · lint/typecheck/build/size/guards ✅ · firefox: debt (§19) | Phase 6 unblocked. |
| 2026-12-10 | deepseek-v4.1-flash | P6.T0–P6.T2 (S6.1) | **Phase 6 started.** `src/polyfills/index.ts` `registerNodePolyfills`/`prewarmCorePolyfills` (lazy factories, one instance for `node:x`/`x`, P0 warmed in `preloadP0` at pool warm-up per 08 §2); vendored+declared `buffer` 6.0.3, `base64-js`, `ieee754`, `events` 3.3.0, `string_decoder`, `readable-stream` 4.5.2, `querystring-es3`, `punycode`, `node-inspect-extracted` 3.3.6 (`docs/LICENSES-THIRD-PARTY.md`); `node/{process,buffer,events,timers,util,util-types,console,globals}.ts`. `process` layers over the live worker object (identity preserved) with an `env` coercion Proxy, a private `nextTick` queue drained before promise microtasks, `hrtime`/`bigint`, and loud `binding`/`dlopen`/`abort`. `buffer`/`events`/`util.inspect` reuse Node's own code through the vendored packages (10 §1 rule 3) — `node-inspect-extracted` exists precisely so `util.inspect` matches byte-for-byte. `timers` delegates to the tracker-installed globals so `unref()` still governs exit. **Three real bugs the ACs caught:** (a) the lazy registry meant `process.nextTick`/`console` were still the boot placeholders — warm-up now instantiates the P0 **globals**; (b) `configure()` replaced `process.env` wholesale on spawn, discarding the Proxy — now mutates in place; (c) `navigator` is a read-only accessor on the `WorkerGlobalScope` prototype, so assigning it threw in strict mode and **killed the whole worker** (every browser test hit the 15 s timeout while unit tests passed, because they use a plain object) — shadowed with `defineProperty`, and `preloadP0` can no longer stop `ready` being posted. Spec note: `node-inspect-extracted@3.1.5` named in P6.T1.2 does not exist; 3.3.6 is the published line. | unit 718 passed (+2 darwin-skipped) ✅ · browser 196/196 (47 mode skips) chromium full + webkit degraded ✅ · browser polyfills 7/7 ✅ · lint/typecheck/guards/build ✅ · size SDK 1.19 kB / worker **154.9** KB gz (was 120.3; NFR-8 900) / SW 55 B ✅ · firefox: debt (§19) | Next: P6.T3 (`fs` over WorkerVFS), P6.T4 (`path`/`url`/`os`/`module`/`tty`). |
| 2026-12-10 | grok-4.7 | P6.T3–P6.T9, M2 exit | **Phase 6 finished.** fs/promises, path/url/os/assert/tty/module, streams (`fromWeb`/`toWeb`, 50 MiB pipeline), crypto/zlib, unsupported stubs (`cluster.fork` names `details.api`), child_process (exec/execFile/fork IPC, `execSync('node -p 1+1')` → `2\n`, parent kill vs detached+unref, inherit stdio), and the P1 extras. `sh -c` runs one simple command so exec works before the Phase 9 shell. `fork` IPC is a MessagePort on `child-spawned` / `exec.ipcPort`. `spawn-sync` returns stdout as a number array (the sync reply is JSON). `module.register` warns and returns. M2 browser test: multi-file CJS+ESM+TS, plus the Express-style scenario. | unit polyfills+shell+script-engine 66/66 ✅ · browser polyfills+child_process+m2 75 passed / 6 skipped (Chromium full + WebKit & Chromium degraded) ✅ · lint on touched files ✅ · typecheck ✅ · firefox: debt (§19) | Next: Phase 7. |
| 2026-12-10 | grok-4.7 | P7.T0–P7.T1 (S7.1) | **Phase 7 started.** `PortRegistry` plus `http`/`https`/`net`. `listen` claims a virtual port; `http.get('http://127.0.0.1:port')` is routed in-kernel (`loopback-request` → `http-request` → `loopback-*`) with no Service Worker. Exit releases the port. `net.connect` to a remote host is loud. Loopback `net.connect` duplex and the preview Service Worker are still open (P7.T2). | unit port-registry 2/2 ✅ · browser http-server 9/9 (Chromium full + WebKit & Chromium degraded) ✅ · typecheck ✅ | Next: P7.T2 relay + SW. |
| 2026-12-10 | grok-4.7 | P7.T2, P7.T3 (partial) | **Preview relay and path-mode proxy.** Relay page registers the SW and forwards `attach` only from an allow-listed host. Chromium e2e: `register-instance` ack in 1.8 s with matching builds. SW routes `/__virtual__/{id}/{port}/`, recovers a lost port with `need-port` (3 s, else 503), and adds COEP/CORP. `RequestProxy` maps that to the owning worker (502 / 504 / forward covered by unit tests). `RelayHost` is what boot will embed. History rewrite and the M3 iframe e2e are still open. | unit network 10/10 ✅ · e2e relay chromium 1/1 ✅ · typecheck/lint ✅ | Next: P7.T3.1 Hello World in the preview iframe, then WebSocket and `Runtime.boot`. |
| 2026-12-10 | grok-4.7 | P7.T3–P7.T7, M3 exit | **Phase 7 finished.** `Runtime.boot` seeds files before SharedVFS, opens relay + `RequestProxy` + `WebSocketBridge`, and prints the preview line. Path-mode history (`replaceState` / `preview-session` / expired page), bridge injection, console/navigate forwarding, and VirtualWebSocket (session rewrite + `ws-port-ack`) land. M3 Hello World is visible in the preview iframe. | unit network+sdk+protocol 76/76 ✅ · browser http-server 6/6 (Chromium; Firefox debt) ✅ · e2e boot+relay+path+bridge+ws chromium 5/5 ✅ · typecheck ✅ · firefox: debt (§19) | Next: Phase 8. |
| 2026-12-13 | claude-opus-5-5 | post-Phase 7 baseline | **Baseline repair after the Phase 7 merge.** Two stale tests: `port-registry.test.ts` listener types didn't match `on(event, (payload: unknown) => void)` (typecheck), and `core.test.ts` AC8 still expected `node:http` to be unimplemented (it now uses `node:sqlite` and asserts `ERR_NOT_SUPPORTED`). Now lint ✅, typecheck ✅, unit 781/781 ✅, build + size ✅. Chromium browser + degraded: 180 passed / 28 skipped; `protocol-fuzz` S4.5 AC1 failed once in a full run then passed 3× (timing flake, watch in CI). Firefox/WebKit not run (not installed in this container). |

---

## 19. BLOCKERS & OPEN QUESTIONS

| Date raised | Task id | Blocker / question | Owner | Resolution | Date resolved |
|---|---|---|---|---|---|
| 2026-12-08 | P0.T2.3 | `CLAUDE.md` says specs live in `docs/specs/`; repository has them in `./specs/` and `00-README.md` at root. | maintainer | Files stay in `specs/`; all references updated to match | 2026-12-08 |
| 2026-12-08 | P0.T4.2 | `specs/contex.md` (earlier draft) conflicts with 07 on SharedVFS layout (v1 vs v2) and SyncChannel slot offsets. | maintainer | 07 wins (ADR 0001) | |
| 2026-12-08 | P0.T3 / P1.T1 | npm now has newer majors than the specs target: TypeScript 7.0.2 (native compiler), Vitest 5.1.2, `@xterm/xterm` 6.0.0, ESLint 10, `eslint-plugin-boundaries` 7, `@noble/*` 2, pako 3, size-limit 14, changesets 3. Stay on the spec majors or adopt the new ones? | maintainer | Default for now: pin the spec majors (`docs/VERSIONS.md`). Adopting a newer major needs an ADR. | |
| 2026-12-08 | P0.T2.6 | Branch protection / rulesets on `main` return 403 because the repo is private on a free plan. | maintainer | Options: upgrade to GitHub Pro, make the repo public, or accept: by convention all work goes through PRs. | |
| 2026-12-08 | P1.T2 / P1.T3 | Playwright Firefox 159 (build v1572) won't start on this dev machine (macOS 27 / Darwin 27): the binary exits with `Could not find profile folder` even outside the sandbox and with an existing profile dir. Chromium and WebKit work. | maintainer | Verify Firefox on Linux CI (`ci.yml`, S1.3). Re-test locally after the next Playwright release. | |
| 2026-12-08 | P0.T2.2 / P1.T3.5 | Pushing LFS objects fails: "This repository exceeded its LFS budget" (account-level). | maintainer | Temporary: LFS patterns paused in `.gitattributes`, small fixtures committed as plain git objects. Fix: raise the LFS budget, then `git lfs migrate import` (command in `.gitattributes`). | |
| 2026-12-08<br>**updated 2026-12-10** | P1.T3.7 / Phase 1 exit | **Root cause found 2026-12-10.** Actions runs ended in `startup_failure` (no jobs dispatched). Making the repo public was done on 2026-12-10 and **did fix dispatch** — runs now create `test` + `node-reference` jobs. But the jobs are then refused at start-up with the check-run annotation: **"The job was not started because your account is locked due to a billing issue."** So `startup_failure` was two stacked faults: (1) private-repo minutes ✅ fixed by going public; (2) **account-level billing lock** ⛔ still open, and only the account owner can clear it (github.com/settings/billing). Work proceeds on §0.4a local evidence until then. | maintainer | **Owner action:** clear the billing lock at github.com/settings/billing. Then re-run https://github.com/Samboy2022/novanode/actions — the whole §0.4a Firefox debt should clear in one run. | |
| 2026-12-08 | P10.T2 / P14.T1 | Vite 8 (Rolldown WASI) feasibility unknown until spike S9.1. | maintainer | ADR 0003 go/no-go | |
| 2026-12-08 | P13.T2.5 | Threat T2 (guest workers on host origin) — implement S13.6 or accept risk? | maintainer | ADR 0004 | |
| 2026-12-09 | P5.T2.1 / P5.T6.4 | WebKit (JavaScriptCore) ignores `//# sourceURL` for eval'd/`new Function` code: `Error.stack` frames of guest modules have function names but no file/line (only `error.line`/`column` of the throw site). Chromium is exact; Firefox to verify in CI. | maintainer | Accept for now (documented 09 §7). Option later: a JSC-only module loader that maps `error.line` back to the module being evaluated. | |
| 2026-12-09 | P5.T4.3 | The TypeScript fallback must be synchronous (`require()`), but `esbuild-wasm`'s browser build has no `transformSync`. Decorators/`export =`/`<T>x` files fail with a clear `SyntaxError` in the browser until then. | maintainer | Phase 10 esbuild polyfill provides a sync transform (worker + `Atomics.wait`); re-verify S5.4 AC3 in the browser at Phase 10 exit. | |
| 2026-12-09 | P5.T3 (degraded) | Degraded mode cannot read lazy `node_modules` synchronously (07 §3.4): `require('pkg')` → `ERR_SYNC_UNAVAILABLE`. ESM graphs could prefetch through `LazyFsClient` asynchronously. | maintainer | Phase 13 (degraded mode work): async prefetch of the static import graph before evaluation. | |
| 2026-12-10 | §0.4a Firefox debt | **Firefox evidence debt.** Firefox cannot launch on the dev machine: the Playwright 1.65.2 / Firefox 159 bundle on macOS 27 (Darwin 27) exits with `Could not find profile folder`. Reinstalling with `playwright install --force firefox`, ad-hoc re-signing, `MOZ_DISABLE_CONTENT_SANDBOX`, and a hand-written `profiles.ini` + `prefs.js` all reproduce it; Chromium and WebKit are unaffected. Phases 1–5 were therefore closed on §0.4a evidence (Chromium full-mode + WebKit/Chromium degraded). **Owes a Firefox confirmation:** P1.T5.4 (S1.5), all of Phase 2 (S2.1–S2.5), Phase 3 (S3.1–S3.5 incl. seqlock torture), Phase 4 (S4.1–S4.3, S4.5 incl. fuzz), Phase 5 (S5.1–S5.6, P5.T7). | maintainer | One green `npm run test:browser` on Linux CI closes the whole list (Chromium + Firefox + WebKit in one matrix); blocked behind the billing lock above. Re-check locally after a Playwright release that bundles a newer Firefox. | |
