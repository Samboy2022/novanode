/**
 * S7.5: VirtualWebSocket echoes through the preview bridge (AC1). AC4 (Vite HMR) is Phase 11.
 */
import { expect, test } from '@playwright/test';

const HOST = 'https://host.localtest.me:5443';

test.describe('S7.5 VirtualWebSocket', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium evidence; Firefox is the CI debt');

  test('AC1: preview page echoes a text frame through the guest upgrade handler', async ({ page }) => {
    await page.goto(`${HOST}/m3-ws.html`);
    await expect(page.locator('body')).toHaveAttribute('data-state', /ready|degraded/, { timeout: 20_000 });
    const preview = page.frameLocator('#preview');
    await expect(preview.locator('body')).toHaveAttribute('data-echo', 'ping', { timeout: 20_000 });
  });
});
