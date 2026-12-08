import { NN_BUILD } from '../shared/build-info';

/** Runtime lifecycle states (05 §6.1, 02 §5). */
export type RuntimeState = 'idle' | 'booting' | 'ready' | 'degraded' | 'failed' | 'disposed';

/** Preview routing mode (11 §4, ADR 0002). */
export type PreviewMode = 'path' | 'subdomain';

/** Options for `Runtime.boot()` (FR-1.2, 06 §8). `boot` itself lands in S11.1 (Phase 7). */
export interface BootOptions {
  workerUrl?: string;
  serviceWorkerUrl?: string;
  instanceId?: string;
  previewOrigin?: string;
  previewMode?: PreviewMode;
  env?: Record<string, string>;
  memoryBudgetMb?: number;
  sharedVfsMb?: number;
  poolSize?: number;
  registryUrl?: string;
  wasmCdnUrl?: string;
  allowInstallScripts?: string[];
  egressProxy?: string;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
}

/**
 * One booted NovaNode instance in one tab (the SDK facade over the kernel, 05 §2).
 * S1.1 scaffold: only the build identity exists so far; `boot`, `dispose`, `spawn`, `fs`, `npm`
 * and events are added story by story (S11.1 first).
 */
export class Runtime {
  /** Build hash of this SDK; must equal the worker's and Service Worker's (06 §10). */
  static readonly build: string = NN_BUILD;

  private constructor() {}
}
