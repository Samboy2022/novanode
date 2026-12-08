# ADR 0001 — Source of truth across the spec pack

**Status:** Accepted
**Date:** 2026-12-08
**Deciders:** maintainer
**Related:** `00-README.md` "Source of truth rule", `BUILD-PLAN.md` §0.3, §19 (P0.T4.2), `specs/contex.md` banner

## Context
The spec pack has three layers that sometimes disagree:
1. `specs/05-ARCHITECTURE.md`, which defines the canonical names (classes, messages, statuses, file paths).
2. Subsystem specs `specs/07`–`specs/14`, which give the detailed designs.
3. `specs/contex.md`, an earlier draft blueprint that came before both.

Known conflicts in `contex.md`:
- SharedVFS layout v1 (32-byte header, linear scan of 65,536 entries) vs **layout v2** in 07 §3 (64-byte header, 131,072-slot FNV-1a open-addressing hash index, 272-byte entries).
- SyncChannel payload starts at Int32 `[3..]` vs `[8..]` in 07 §4.1 (v2 adds `FLAGS`, `HANDLE` and reserved words).
- File names (`bash-parser.ts`, `process-worker-entry.ts`) vs `lexer.ts`/`parser.ts` and `worker-entry.ts` in 05 §3.
- A partial message list vs the complete protocol in 08 §8.
- Its roadmap, which `BUILD-PLAN.md` and 01 §7 replace (including the "< 5 s install" target, now ≤ 15 s cold / ≤ 1.5 s warm).

## Decision
1. **05 wins over every other file** for names. Any other file that disagrees has a bug, and the fix goes in the same change that finds it.
2. **07–14 win over `contex.md`** for designs. `contex.md` is kept for intent only, except its §5 "Hard-won edge cases", which **remain binding**: per-tab `instanceId`, react = react-dom, touch CSS entries last, stop dev workers before a production build, keep the snapshot + `lazyFsPort` fallback.
3. **SharedVFS layout v2** (07 §3) and the **v2 SyncChannel slot layout** (07 §4.1) are adopted. `LAYOUT_VERSION` header word = `2`. Nothing implements v1.
4. When code and specs disagree, one of them is fixed in the same PR, and the change is noted in `BUILD-PLAN.md` §18 (CLAUDE.md "How to work a story" step 6).

## Consequences
- Agents read 05 before any subsystem spec and never take names from `contex.md`.
- Phase 3 implements v2 directly. There is no migration path from v1 because v1 never shipped.
- Reviewers reject PRs that add names missing from 05 or 07–14 unless the PR also updates the spec.

## Alternatives considered
- *Delete `contex.md`.* Rejected: its edge cases and intent are still useful, and the banner already marks it as superseded.
- *Implement v1 first because it is simpler.* Rejected: a linear scan is too slow for reads that touch `node_modules` heavily (07 §3), and replacing the layout later would mean rewriting the reader, writer and compaction code.
