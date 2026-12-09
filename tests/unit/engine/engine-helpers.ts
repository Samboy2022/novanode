/**
 * Helpers for script-engine unit tests: a `MemoryVolume` with files and a `ScriptEngine` on it.
 * Guest code runs in Node's realm here, so it reaches process/timers through `require()`
 * (the engine's builtins) rather than globals.
 */
import { BuiltinRegistry, registerCoreBuiltins } from '../../../src/engine/builtins';
import { ScriptEngine, type ScriptEngineOptions } from '../../../src/engine/script-engine';
import { Logger } from '../../../src/shared/logger';
import { posix } from '../../../src/shared/path';
import { MemoryVolume } from '../../../src/vfs/memory-volume';

export const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Creates a volume holding `files` (absolute paths). */
export function volumeWith(files: Record<string, string>): MemoryVolume {
  const logger = Logger.create({ level: 'warn' });
  const volume = new MemoryVolume({ budgetBytes: 64 * 1024 * 1024, logger });
  for (const [path, content] of Object.entries(files)) {
    volume.apply({ op: 'mkdir', path: posix.dirname(path), recursive: true });
    volume.apply({ op: 'write', path, data: enc(content) });
  }
  return volume;
}

/** A unique global slot guest code can write results to. */
export function resultSlot(): { name: string; get: () => unknown } {
  const name = `__nnResult${Math.random().toString(36).slice(2)}`;
  return { name, get: () => (globalThis as Record<string, unknown>)[name] };
}

/** Engine over `files` with the Phase 5 builtins. */
export function engineWith(files: Record<string, string>, opts: Partial<ScriptEngineOptions> = {}): { engine: ScriptEngine; volume: MemoryVolume } {
  const volume = volumeWith(files);
  const scope: Record<string, unknown> = { setTimeout, setInterval, setImmediate, clearTimeout, clearInterval, clearImmediate };
  const builtins = registerCoreBuiltins(new BuiltinRegistry(), { process: { env: {} }, cwd: () => '/project', global: scope, buffer: Uint8Array });
  const engine = new ScriptEngine({ fs: volume, cwd: () => '/project', builtins, ...opts });
  return { engine, volume };
}
