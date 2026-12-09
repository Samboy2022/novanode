/// <reference lib="webworker" />
/**
 * Test-only Process Worker entry: the production `WorkerKernel` plus the `__test-*` targets.
 * Browser process tests load this instead of `src/threading/worker-entry.ts`.
 */
import { installWorkerKernel, type WorkerGlobalScopeLike } from '../../src/threading/worker-kernel';
import { TEST_TARGETS } from './test-targets';

installWorkerKernel(self as unknown as WorkerGlobalScopeLike, { targets: TEST_TARGETS });
