# ADR 0004 — Host Process Workers on the preview origin (threat T2)

**Status:** Proposed (placeholder; decided in Phase 13/14, BUILD-PLAN P13.T2.5 / S13.6)
**Date:** 2026-12-08
**Related:** `specs/16-SECURITY-THREAT-MODEL.md` T1, T2 and §6 checklist, BUILD-PLAN §19

## Context
Web Workers inherit their creator's origin, so guest code in Process Workers runs on the **host** origin. It can reach
host IndexedDB, Cache Storage and OPFS, and same-origin `fetch`. The controls in 16 T1/T2 (wrapped `fetch`,
`indexedDB`/`caches`/`navigator.storage` hidden from guests) are defence in depth, not a sandbox.

## Decision
_TBD:_ either implement S13.6 (the relay creates the Process Workers on the preview origin) or record an explicit risk acceptance.
The security release gate (16 §6) requires this decision.

## Consequences
_TBD._
