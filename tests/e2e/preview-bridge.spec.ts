/**
 * S7.6: preview bridge forwards console/errors and navigations; wrong origins are ignored.
 */
import { expect, test } from '@playwright/test';

const HOST = 'https://host.localtest.me:5443';

test.describe('S7.6 preview bridge', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium evidence; Firefox is the CI debt');

  test('AC1–AC3: console + navigate events reach the host; foreign origins are ignored', async ({ page }) => {
    await page.goto(`${HOST}/m3.html`);
    await expect(page.locator('body')).toHaveAttribute('data-state', /ready|degraded/, { timeout: 30_000 });
    await expect(page.frameLocator('#preview').locator('body')).toContainText('Hello World', { timeout: 30_000 });

    await page.evaluate(() => {
      const w = window as unknown as {
        __nn?: { on: (event: string, fn: (p: unknown) => void) => () => void };
        __seen: { type: string; payload: unknown }[];
      };
      w.__seen = [];
      w.__nn?.on('preview-console', (payload) => w.__seen.push({ type: 'preview-console', payload }));
      w.__nn?.on('preview-navigate', (payload) => w.__seen.push({ type: 'preview-navigate', payload }));
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://evil.example',
          data: { source: 'novanode-preview', type: 'preview-console', level: 'error', args: ['evil'] },
        }),
      );
    });

    const previewFrame = page.frames().find((f) => f.url().includes('preview.localtest.me'));
    expect(previewFrame).toBeTruthy();
    await previewFrame!.waitForFunction(() => Boolean(document.body?.textContent?.includes('Hello World')));
    await previewFrame!.evaluate(() => {
      console.error('bridge-probe');
      history.pushState(null, '', '/about');
    });

    await expect.poll(async () => {
      return page.evaluate(() => {
        const seen = (window as unknown as { __seen: { type: string; payload: { args?: string[] } }[] }).__seen ?? [];
        return {
          probe: seen.some((e) => e.type === 'preview-console' && e.payload.args?.includes('bridge-probe')),
          nav: seen.some((e) => e.type === 'preview-navigate'),
          evil: seen.some((e) => e.type === 'preview-console' && e.payload.args?.includes('evil')),
        };
      });
    }).toEqual({ probe: true, nav: true, evil: false });
  });
});
