/**
 * NovaNode public SDK entry (03 §1: one entry class `Runtime`, plus errors and types).
 * No default exports; no top-level side effects (`sideEffects: false`).
 */
export { Runtime } from './sdk/runtime';
export type { BootOptions, PreviewMode, RuntimeState } from './sdk/runtime';
export type { FeatureMode, FeatureProbes, RuntimeFeatures } from './sdk/features';
export type { KillOptions, ProcessHandle, ProcessOutputStream, ProcessSignal } from './sdk/process-handle';
export type { ProcessExitEvent, ProcessRecord, ProcessStartEvent, ProcessStatus, SpawnOptions } from './threading/process-manager';
export type { CrashReport, LogEntry, LogLevel } from './shared/logger';
export { NovaError } from './shared/errors';
export type { NovaErrorJSON } from './shared/errors';
