/**
 * S11.1 boot/dispose page for Playwright.
 */
import { Runtime } from '../../src/index';

declare const __NN_PREVIEW_ORIGIN__: string;

const out = document.getElementById('out');

(async () => {
  const first = await Runtime.boot({
    instanceId: 'boot-e2e',
    previewOrigin: __NN_PREVIEW_ORIGIN__,
    workerUrl: '/__worker__.js',
    poolSize: 1,
  });
  let duplicate = '';
  try {
    await Runtime.boot({ instanceId: 'boot-e2e', previewOrigin: __NN_PREVIEW_ORIGIN__, poolSize: 0 });
  } catch (err) {
    duplicate = err && typeof err === 'object' && 'code' in err ? String((err as { code: string }).code) : String(err);
  }
  const stateBefore = first.state;
  const started = performance.now();
  first.dispose();
  const disposeMs = performance.now() - started;
  document.body.dataset.result = JSON.stringify({
    state: stateBefore,
    mode: first.features.mode,
    duplicate,
    disposeMs,
    disposed: first.state,
  });
  if (out) out.textContent = document.body.dataset.result;
})().catch((err: unknown) => {
  document.body.dataset.state = 'failed';
  if (out) out.textContent = err instanceof Error ? err.message : String(err);
});
