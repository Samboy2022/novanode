/**
 * Process Worker entry → `dist/public/host/__worker__.js` (05 §3, 08 §9, S4.1).
 *
 * This entry must not export anything: an IIFE with exports would create a global that
 * guest code could see.
 */
import { installWorkerKernel, type WorkerGlobalScopeLike } from './worker-kernel';

installWorkerKernel(self as unknown as WorkerGlobalScopeLike);

export {};
