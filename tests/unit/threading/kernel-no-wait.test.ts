import { ESLint } from 'eslint';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../../..');
const WORKER_HALVES = new Set(['worker-entry.ts', 'shared-vfs-reader.ts', 'sync-channel-client.ts']);

describe('S3.4 AC5 the kernel never calls Atomics.wait', () => {
  const eslint = new ESLint({ cwd: ROOT });
  const waitErrors = async (code: string, file: string) => {
    const [r] = await eslint.lintText(code, { filePath: join(ROOT, file) });
    return r!.messages.filter((m) => m.ruleId === 'no-restricted-syntax' && m.message.includes('Atomics.wait'));
  };

  it('lint rejects Atomics.wait in kernel threading files', async () => {
    const code = 'export function f(a: Int32Array): string {\n  return Atomics.wait(a, 0, 0);\n}\n';
    expect(await waitErrors(code, 'src/threading/sync-channel.ts')).toHaveLength(1);
    expect(await waitErrors(code, 'src/threading/shared-vfs.ts')).toHaveLength(1);
    expect(await waitErrors(code, 'src/vfs/memory-volume.ts')).toHaveLength(1);
    // Worker halves are exempt by name.
    expect(await waitErrors(code, 'src/threading/sync-channel-client.ts')).toHaveLength(0);
  }, 60_000);

  it('only the worker halves in src/threading contain Atomics.wait', () => {
    const dir = join(ROOT, 'src/threading');
    const offenders = readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !WORKER_HALVES.has(f))
      .filter((f) => /Atomics\s*\.\s*wait\s*\(/.test(readFileSync(join(dir, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
