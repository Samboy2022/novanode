/**
 * M0 exit-test page (BUILD-PLAN Phase 1, P1.T2.5): prints `crossOriginIsolated` and the build
 * hash of the SDK, worker, Service Worker and relay. All four hashes must match.
 */
import { Runtime } from '../../src/index';

declare const __NN_PREVIEW_ORIGIN__: string;

interface Check {
  name: string;
  value: string;
  ok: boolean;
}

async function hashOf(url: string): Promise<string> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) return `HTTP ${res.status}`;
  const match = /novanode build ([0-9a-f]+)/.exec(await res.text());
  return match?.[1] ?? 'no hash';
}

async function run(): Promise<Check[]> {
  const sdk = Runtime.build;
  const [worker, sw, relay] = await Promise.all([
    hashOf('/__worker__.js'),
    hashOf(`${__NN_PREVIEW_ORIGIN__}/__runtime_sw__.js`),
    hashOf(`${__NN_PREVIEW_ORIGIN__}/__nn_relay__.html`),
  ]);
  return [
    { name: 'crossOriginIsolated', value: String(self.crossOriginIsolated), ok: self.crossOriginIsolated },
    { name: 'SDK build', value: sdk, ok: true },
    { name: '__worker__.js build', value: worker, ok: worker === sdk },
    { name: '__runtime_sw__.js build', value: sw, ok: sw === sdk },
    { name: '__nn_relay__.html build', value: relay, ok: relay === sdk },
  ];
}

const out = document.getElementById('out');
run().then(
  (checks) => {
    for (const c of checks) console.log(`${c.name}: ${c.value}`);
    if (out) {
      out.textContent = '';
      for (const c of checks) {
        const line = document.createElement('div');
        line.className = c.ok ? 'ok' : 'bad';
        line.textContent = `${c.ok ? '✔' : '✘'} ${c.name}: ${c.value}`;
        out.append(line);
      }
    }
    document.body.dataset.m0 = checks.every((c) => c.ok) ? 'pass' : 'fail';
  },
  (err: unknown) => {
    console.error(err);
    if (out) out.textContent = `M0 check failed: ${String(err)}`;
    document.body.dataset.m0 = 'fail';
  },
);
