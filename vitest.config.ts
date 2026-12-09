import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

/**
 * Vitest 4 projects (S1.3, 15 §1). Vitest 4 dropped `vitest.workspace.ts`; projects live in
 * `test.projects` here (deviation from 04 S1.3, see BUILD-PLAN §18).
 *
 * - `unit`             Node environment, `tests/unit/**`.
 * - `browser`          Chromium + Firefox, served with COOP/COEP → cross-origin isolated (full mode).
 * - `browser-degraded` WebKit + Chromium served **without** COOP/COEP (degraded mode, 05 §11).
 *
 * `NN_BROWSERS=chromium` (comma list) limits the engines locally, e.g. where a Playwright
 * browser cannot start (BUILD-PLAN §19). CI runs the full matrix.
 */

const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

type Engine = 'chromium' | 'firefox' | 'webkit';

function engines(wanted: Engine[]): Array<{ browser: Engine }> {
  const only = process.env.NN_BROWSERS?.split(',').map((s) => s.trim()).filter(Boolean);
  const list = only ? wanted.filter((e) => only.includes(e)) : wanted;
  return list.map((browser) => ({ browser }));
}

const browserInclude = ['tests/browser/**/*.browser.test.ts'];

export default defineConfig({
  define: {
    __NN_BUILD__: JSON.stringify('test-build'),
    __NN_ALLOWED_HOST_ORIGINS__: JSON.stringify(['https://host.localtest.me:5443']),
  },
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts'],
      reporter: ['text-summary', 'html', 'lcov'],
      // NFR-10: 80 % line coverage on kernel + engine. Enforced by `npm run test:coverage` on main.
      thresholds: {
        'src/vfs/**/*.ts': { lines: 80 },
        'src/threading/**/*.ts': { lines: 80 },
        'src/engine/**/*.ts': { lines: 80 },
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'node',
          include: ['tests/unit/**/*.test.ts'],
        },
      },
      {
        extends: true,
        server: { headers: ISOLATION_HEADERS },
        test: {
          name: 'browser',
          include: browserInclude,
          fileParallelism: false,
          provide: { isolated: true },
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: engines(['chromium', 'firefox']),
          },
        },
      },
      {
        extends: true,
        test: {
          name: 'browser-degraded',
          include: browserInclude,
          fileParallelism: false,
          provide: { isolated: false },
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: engines(['webkit', 'chromium']),
          },
        },
      },
    ],
  },
});

declare module 'vitest' {
  interface ProvidedContext {
    /** True when the project serves COOP/COEP (full mode); false for `browser-degraded`. */
    isolated: boolean;
  }
}
