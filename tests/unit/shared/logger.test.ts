import { describe, expect, it } from 'vitest';
import { LOG_BUFFER_SIZE, Logger, type LogEntry } from '../../../src/shared/logger';

describe('S1.4 logger (AC5)', () => {
  it('keeps the last 5,000 entries by default', () => {
    const log = Logger.create({ level: 'debug' });
    expect(log.capacity).toBe(LOG_BUFFER_SIZE);
    expect(LOG_BUFFER_SIZE).toBe(5000);
    for (let i = 0; i < 5100; i++) log.info(`m${i}`);
    const entries = log.entries();
    expect(entries).toHaveLength(5000);
    expect(entries[0]!.msg).toBe('m100');
    expect(entries.at(-1)!.msg).toBe('m5099');
    expect(log.entries(200).map((e) => e.msg)).toEqual(Array.from({ length: 200 }, (_, i) => `m${4900 + i}`));
  });

  it('filters by level (default warn, 06 §8)', () => {
    const log = Logger.create();
    expect(log.level).toBe('warn');
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');
    expect(log.entries().map((e) => e.level)).toEqual(['warn', 'error']);
    log.setLevel('debug');
    expect(log.isEnabled('debug')).toBe(true);
    log.debug('d2');
    expect(log.entries().at(-1)!.msg).toBe('d2');
  });

  it('child loggers share buffer, level and sinks; areas nest', () => {
    let t = 1000;
    const root = Logger.create({ level: 'info', clock: () => t++ });
    const vfs = root.child('vfs');
    const watch = vfs.child('watch');
    const seen: LogEntry[] = [];
    const off = root.addSink((e) => seen.push(e));
    vfs.info('op', { op: 'write' }, 101);
    watch.warn('slow');
    expect(root.entries()).toEqual([
      { time: 1000, level: 'info', area: 'vfs', msg: 'op', pid: 101, data: { op: 'write' } },
      { time: 1001, level: 'warn', area: 'vfs.watch', msg: 'slow' },
    ]);
    expect(seen).toHaveLength(2);
    off();
    vfs.info('after');
    expect(seen).toHaveLength(2);
    root.setLevel('error');
    expect(watch.isEnabled('warn')).toBe(false);
  });

  it('a throwing sink never breaks logging', () => {
    const log = Logger.create({ level: 'debug' });
    log.addSink(() => {
      throw new Error('sink');
    });
    expect(() => log.info('x')).not.toThrow();
    expect(log.size).toBe(1);
    log.clear();
    expect(log.size).toBe(0);
  });

  it('rejects an invalid capacity', () => {
    expect(() => Logger.create({ capacity: 0 })).toThrow(RangeError);
  });
});
