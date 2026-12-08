import { describe, expect, it } from 'vitest';
import reference from '../../fixtures/node-reference/path.json';
import { DEFAULT_CWD, createPosixPath, posix } from '../../../src/shared/path';

interface Case {
  fn: string;
  args: unknown[];
  result?: unknown;
  error?: string;
}

const ref = reference.cases as { cwd: string; sep: string; delimiter: string; list: Case[] };
const p = createPosixPath(() => ref.cwd);

describe('S1.4 posix path matches real Node 22 (AC3)', () => {
  it('has at least 200 Node-generated cases', () => {
    expect(ref.list.length).toBeGreaterThanOrEqual(200);
  });

  it('has the same sep and delimiter', () => {
    expect(p.sep).toBe(ref.sep);
    expect(p.delimiter).toBe(ref.delimiter);
  });

  for (const c of ref.list) {
    it(`${c.fn}(${c.args.map((a) => JSON.stringify(a)).join(', ')})`, () => {
      const fn = (p as unknown as Record<string, (...a: unknown[]) => unknown>)[c.fn]!;
      if (c.error) {
        expect(() => fn(...c.args)).toThrow(expect.objectContaining({ code: c.error }));
      } else {
        expect(fn(...c.args)).toEqual(c.result);
      }
    });
  }
});

describe('S1.4 posix path cwd provider', () => {
  it('default instance resolves against /project (03 §1)', () => {
    expect(DEFAULT_CWD).toBe('/project');
    expect(posix.resolve('src/App.tsx')).toBe('/project/src/App.tsx');
    expect(posix.resolve()).toBe('/project');
  });

  it('reads the cwd lazily on every call', () => {
    let cwd = '/a';
    const q = createPosixPath(() => cwd);
    expect(q.resolve('x')).toBe('/a/x');
    cwd = '/b';
    expect(q.resolve('x')).toBe('/b/x');
  });
});
