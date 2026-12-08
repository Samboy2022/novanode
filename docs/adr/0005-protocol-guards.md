# ADR 0005 — Hand-rolled generated protocol guards (no zod)

**Status:** Accepted
**Date:** 2026-12-08
**Deciders:** maintainer
**Related:** `specs/05-ARCHITECTURE.md` §2 layer rule 4 and §9, `specs/08-PROCESS-MODEL-AND-WORKER-PROTOCOL.md` §8.3, `specs/16-SECURITY-THREAT-MODEL.md` T5, CLAUDE.md golden rule 4, story S1.4

## Context
Every kernel ↔ worker, kernel ↔ SW and host ↔ preview message crosses a trust boundary (guest code is untrusted).
Validation runs on hot paths (stdout frames, HTTP chunks, `vfs-sync`), so it has to be fast and small. NFR-8 caps the
SDK at 120 KB gzip and the SW at 20 KB gzip.

## Decision
1. The message unions `KernelToWorker` and `WorkerToKernel` (08 §8.1–8.2), plus the SW/relay/bridge messages, are defined **only** in `src/shared/protocol.ts`.
2. `scripts/gen-guards.ts` (`npm run gen:guards`, run with `tsx`) reads those types and **generates** `src/shared/protocol.guards.ts`, which exports `isKernelToWorker(x)` / `isWorkerToKernel(x)` plus one guard per message.
3. Generated guards check the following:
   - the value is a plain object whose prototype is `Object.prototype` or `null`;
   - it has no `__proto__`, `constructor` or `prototype` own keys, at any depth;
   - `type` is a known literal;
   - required fields exist with the correct primitive type;
   - `Uint8Array`/`ArrayBuffer`/`SharedArrayBuffer`/`MessagePort` are checked with `instanceof`;
   - size caps hold: strings ≤ 1 MiB, header arrays ≤ 256 pairs, URLs ≤ 8 KiB (08 §8.3).
4. **No zod or other runtime schema library** in the SDK, worker or SW bundles.
5. The generated file is committed. CI runs `npm run gen:guards && git diff --exit-code src/shared/protocol.guards.ts` (06 §9).
6. On failure, the receiver drops the message and logs `protocol-violation`. On the kernel side, a pid/worker mismatch also kills the worker. Nothing throws across the boundary.

## Consequences
- Every protocol change means editing `protocol.ts`, regenerating and committing both files.
- The generator only needs to understand the TypeScript subset used in `protocol.ts` (unions of object literals, literal types, arrays, tuples, `Record<string,string>`, optional fields). Keep the protocol inside that subset.
- Guard behaviour is unit-tested, including `__proto__` rejection (S1.4 AC4), and fuzzed with 10k random messages before release (16 §6).

## Alternatives considered
- *zod / valibot.* Rejected: they add bundle weight and per-message allocation cost on hot paths, and a schema would duplicate the TypeScript types.
- *Hand-written guards.* Rejected: they drift from the types, which generation prevents.
- *`typia` or another compile-time transformer.* Rejected: it adds a build-time compiler plugin dependency for a small, stable subset we can generate ourselves.
