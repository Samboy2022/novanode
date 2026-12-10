/**
 * S11.1 Runtime.boot / dispose (AC1–AC4). Artifact mismatch is covered by the worker pool unit path.
 */
import { expect, test } from '@playwright/test';

const HOST = 'https://host.localtest.me:5443';

test.describe('S11.1 Runtime.boot', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium evidence; Firefox is the CI debt');

  test('AC1–AC4: state machine, duplicate id, dispose', async ({ page }) => {
    await page.goto(`${HOST}/boot-check.html`);
    await expect(page.locator('body')).toHaveAttribute('data-result', /.+/, { timeout: 20_000 });
    const result = JSON.parse((await page.locator('body').getAttribute('data-result')) ?? '{}') as {
      state: string;
      mode: string;
      duplicate: string;
      disposeMs: number;
      disposed: string;
    };
    expect(result.state === 'ready' || result.state === 'degraded').toBe(true);
    expect(result.mode === 'full' || result.mode === 'degraded').toBe(true);
    expect(result.duplicate).toBe('ERR_RUNTIME_EXISTS');
    expect(result.disposed).toBe('disposed');
    expect(result.disposeMs).toBeLessThan(500);
  });
});
