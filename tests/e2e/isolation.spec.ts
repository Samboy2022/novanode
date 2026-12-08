import { expect, test } from '@playwright/test';

const HOST = 'https://host.localtest.me:5443';
const PREVIEW = 'https://preview.localtest.me:5444';

test.describe('S1.2 two-origin HTTPS dev servers', () => {
  test('AC1: the host page is cross-origin isolated (Chromium, Firefox)', async ({ page, browserName }) => {
    await page.goto(`${HOST}/`);
    const isolated = await page.evaluate(() => self.crossOriginIsolated);
    if (browserName === 'webkit') {
      // Safari has no COEP `credentialless`: WebKit is the degraded-mode engine (05 §11). Recorded, not required.
      test.info().annotations.push({ type: 'webkit-crossOriginIsolated', description: String(isolated) });
      expect(typeof isolated).toBe('boolean');
      return;
    }
    expect(isolated).toBe(true);
    expect(await page.evaluate(() => typeof SharedArrayBuffer)).toBe('function');
  });

  test('AC1: the host page sends COOP/COEP/CORP and the worker CSP', async ({ request }) => {
    const page = await request.get(`${HOST}/`);
    expect(page.headers()['cross-origin-opener-policy']).toBe('same-origin');
    expect(page.headers()['cross-origin-embedder-policy']).toBe('credentialless');
    const worker = await request.get(`${HOST}/__worker__.js`);
    expect(worker.status()).toBe(200);
    expect(worker.headers()['cross-origin-resource-policy']).toBe('same-origin');
    expect(worker.headers()['content-security-policy']).toContain("'unsafe-eval'");
  });

  for (const path of ['/__nn_relay__.html', '/__runtime_sw__.js']) {
    test(`AC2: preview serves ${path} with no-cache and CORP cross-origin`, async ({ request }) => {
      const res = await request.get(`${PREVIEW}${path}`);
      expect(res.status()).toBe(200);
      const h = res.headers();
      expect(h['cache-control']).toBe('no-cache');
      expect(h['cross-origin-resource-policy']).toBe('cross-origin');
      expect(h['cross-origin-embedder-policy']).toBe('credentialless');
      expect(h['service-worker-allowed']).toBe('/');
    });
  }

  test('AC3: subdomain URLs reach the preview server', async ({ request }) => {
    const res = await request.get('https://a1b2-5173.preview.localtest.me:5444/__nn_relay__.html');
    expect(res.status()).toBe(200);
    expect(await res.text()).toMatch(/<meta name="nn-build" content="[0-9a-f]+">/);
  });

  test('M0: SDK, worker, SW and relay report one build hash', async ({ page, browserName }) => {
    test.skip(browserName === 'webkit', 'M0 exit test targets Chromium and Firefox (WebKit is degraded mode).');
    await page.goto(`${HOST}/`);
    await expect(page.locator('body')).toHaveAttribute('data-m0', 'pass');
  });
});
