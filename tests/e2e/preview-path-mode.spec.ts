/**
 * M3 exit: `node server.js` Hello World is visible in the preview iframe (15 §5 #1).
 */
import { expect, test } from '@playwright/test';

const HOST = 'https://host.localtest.me:5443';

test.describe('M3 preview path mode', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium evidence; Firefox is the CI debt');

  test('Hello World is visible at previewUrl(3000)', async ({ page }) => {
    await page.goto(`${HOST}/m3.html`);
    await expect(page.locator('body')).toHaveAttribute('data-state', /ready|degraded/, { timeout: 20_000 });
    const preview = page.frameLocator('#preview');
    await expect(preview.locator('body')).toContainText('Hello World', { timeout: 20_000 });
  });
});
