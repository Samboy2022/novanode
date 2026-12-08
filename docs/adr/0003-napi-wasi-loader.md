# ADR 0003 — napi-rs WASI loader strategy (Rolldown, Tailwind Oxide)

**Status:** Proposed (placeholder; decided by spike S9.1 in Phase 10, BUILD-PLAN P10.T2)
**Date:** 2026-12-08
**Related:** `specs/13-BUNDLERS-WASM-AND-WASI.md` §5.2, BUILD-PLAN §19 (Vite 8 feasibility)

## Context
Rolldown (Vite 8) and Tailwind Oxide ship napi-rs `wasm32-wasi` builds with two possible entries: the Node entry
(`*.wasi.cjs`) and the browser entry (`*.wasi-browser.js`).

## Decision
_To be written by S9.1._ The default to try first is **Strategy A (Node entry)**, with Strategy B (browser entry) as the fallback (13 §5.2).
Record the go/no-go for Vite 8 here.

## Consequences
_TBD._
