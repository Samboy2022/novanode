import { Logger } from '../../../src/shared/logger';
import { MemoryVolume } from '../../../src/vfs/memory-volume';

/** A volume with a deterministic clock starting at `start` (ms). */
export function makeVolume(opts: { budgetBytes?: number; start?: number } = {}): { vol: MemoryVolume; logger: Logger; setNow: (t: number) => void } {
  let now = opts.start ?? 1_700_000_000_000;
  const logger = Logger.create({ level: 'debug' });
  const vol = new MemoryVolume({ budgetBytes: opts.budgetBytes ?? 64 * 1024 * 1024, clock: () => now, logger });
  return { vol, logger, setNow: (t: number) => { now = t; } };
}

/** Error code thrown by `fn`, or `'ok'`. */
export function codeOf(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? 'unknown';
  }
}
