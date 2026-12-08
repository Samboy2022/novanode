import { defineConfig } from 'vitest/config';

/**
 * Vitest 4 projects (S1.3). Vitest 4 dropped `vitest.workspace.ts`; projects live in
 * `test.projects` here instead (deviation from 04 S1.3 recorded in BUILD-PLAN §18).
 */
export default defineConfig({
  define: {
    __NN_BUILD__: JSON.stringify('test-build'),
    __NN_ALLOWED_HOST_ORIGINS__: JSON.stringify(['https://host.localtest.me:5443']),
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'node',
          include: ['tests/unit/**/*.test.ts'],
        },
      },
    ],
  },
});
