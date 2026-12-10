import { describe, expect, it } from 'vitest';
import { formatPreviewLine } from '../../../src/network/preview-bridge';
import { Runtime } from '../../../src/sdk/runtime';

describe('S11.1 Runtime.boot without a document', () => {
  it('boots degraded, serves previewUrl, rejects a duplicate id, and dispose frees it', async () => {
    const runtime = await Runtime.boot({ instanceId: 'unit-boot', poolSize: 0, previewOrigin: 'https://preview.example' });
    expect(runtime.state).toBe('degraded');
    expect(runtime.previewUrl(3000, '/')).toBe('https://preview.example/__virtual__/unit-boot/3000/');
    await expect(Runtime.boot({ instanceId: 'unit-boot', poolSize: 0 })).rejects.toMatchObject({ code: 'ERR_RUNTIME_EXISTS' });
    runtime.dispose();
    expect(runtime.state).toBe('disposed');
    const again = await Runtime.boot({ instanceId: 'unit-boot', poolSize: 0, previewOrigin: 'https://preview.example' });
    again.dispose();
  });
});

describe('P7.T7 preview line', () => {
  it('dims the tag unless NO_COLOR is set', () => {
    expect(formatPreviewLine('https://x/')).toContain('\u001b[2m[novanode]');
    expect(formatPreviewLine('https://x/', { NO_COLOR: '1' })).toBe('[novanode] ➜  Preview: https://x/\n');
    expect(formatPreviewLine('https://x/', { NO_COLOR: '1', FORCE_COLOR: '1' })).toContain('\u001b[2m');
  });
});
