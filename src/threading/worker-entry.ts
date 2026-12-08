/**
 * Process Worker entry → `dist/public/host/__worker__.js` (05 §3, 08 §9).
 * S1.1 scaffold. `WorkerKernel` (init/exec routing, polyfill preload, `ready` carrying
 * `NN_BUILD`) is implemented in S4.1.
 *
 * This entry must not export anything: an IIFE with exports would create a global that
 * guest code could see.
 */
export {};
