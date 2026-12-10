/**
 * S7.2: the hidden relay registers the Service Worker and accepts `attach` only from the host.
 * Firefox is skipped locally (BUILD-PLAN §19); Chromium is the evidence.
 */
import { expect, test } from '@playwright/test';

const HOST = 'https://host.localtest.me:5443';
const PREVIEW = 'https://preview.localtest.me:5444';

test.describe('S7.2 relay handshake', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium evidence; Firefox is the CI debt');

  test('AC1: register-instance is acknowledged within 2 s', async ({ page }) => {
    await page.goto(`${HOST}/`);
    const result = await page.evaluate(async ({ host, preview }) => {
      const iframe = document.createElement('iframe');
      iframe.src = `${preview}/__nn_relay__.html?v=test#${encodeURIComponent(host)}`;
      const ready = new Promise<{ build: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('relay-ready timed out')), 8000);
        window.addEventListener('message', (event) => {
          if (event.origin !== preview) return;
          const data = event.data as { type?: string; build?: string };
          if (data?.type === 'relay-ready' && data.build) {
            clearTimeout(timer);
            resolve({ build: data.build });
          }
        });
      });
      document.body.appendChild(iframe);
      const handshake = await ready;
      const channel = new MessageChannel();
      const registered = new Promise<{ build: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('registered timed out')), 2000);
        channel.port1.onmessage = (event) => {
          const data = event.data as { type?: string; build?: string };
          if (data?.type === 'registered' && data.build) {
            clearTimeout(timer);
            resolve({ build: data.build });
          }
        };
      });
      iframe.contentWindow?.postMessage({ type: 'attach', instanceId: 'demo', hostOrigin: host, port: channel.port2 }, preview, [channel.port2]);
      const ack = await registered;
      return { ready: handshake.build, ack: ack.build };
    }, { host: HOST, preview: PREVIEW });

    expect(result.ready).toMatch(/^[0-9a-f]+$/);
    expect(result.ack).toBe(result.ready);
  });
});
