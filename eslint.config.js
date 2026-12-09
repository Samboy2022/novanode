// @ts-check
/**
 * ESLint 9 flat config (S1.1, P1.T1.9–P1.T1.10).
 * - Architecture boundaries (05 §2 rule 5, CLAUDE.md "Layout"): sdk → kernel → shared;
 *   engine / polyfills / shell are worker-only and never imported by sdk or kernel code.
 * - Kernel code never evaluates code or blocks: no eval / new Function / Atomics.wait
 *   (golden rule 2, 16 §6). Client halves that run in workers opt out per line with a reason.
 * - No default exports; no import cycles (NFR-10).
 */
import js from '@eslint/js';
import boundaries from 'eslint-plugin-boundaries';
import { importX } from 'eslint-plugin-import-x';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/** Kernel element types (main thread). */
const KERNEL = ['vfs', 'threading', 'network', 'packages', 'persistence'];

/** Files that run on the main thread and must never eval or block. */
const KERNEL_FILES = [
  'src/sdk/**/*.ts',
  'src/vfs/**/*.ts',
  'src/network/**/*.ts',
  'src/packages/**/*.ts',
  'src/persistence/**/*.ts',
  'src/threading/**/*.ts',
  'src/index.ts',
  'src/themes.ts',
];

/** Worker-side files inside kernel folders (the worker halves). */
const WORKER_FILES_IN_KERNEL_DIRS = [
  'src/threading/worker-entry.ts',
  'src/threading/worker-kernel.ts',
  'src/threading/worker-stdio.ts',
  'src/threading/shared-vfs-reader.ts',
  'src/threading/sync-channel-client.ts',
  'src/network/service-worker.ts',
  'src/network/relay.ts',
  'src/network/preview-bridge.ts',
  'src/network/virtual-websocket.ts',
  'src/packages/npm-cli.ts',
];

export default tseslint.config(
  {
    ignores: ['dist/**', 'coverage/**', 'node_modules/**', 'playwright-report/**', 'test-results/**', 'tests/fixtures/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.browser, ...globals.worker },
    },
  },
  {
    files: ['scripts/**', 'tests/**', '*.config.{js,ts,mjs}', 'eslint.config.js'],
    languageOptions: { globals: { ...globals.node } },
  },

  // ── Architecture boundaries ────────────────────────────────────────────────────────────
  {
    files: ['src/**/*.ts'],
    plugins: { boundaries, 'import-x': importX },
    settings: {
      'import-x/resolver': { node: { extensions: ['.ts', '.js', '.mjs'] } },
      'import/resolver': { node: { extensions: ['.ts', '.js', '.mjs'] } },
      'boundaries/include': ['src/**/*.ts'],
      // Files with their own rules: the SDK entry points (directly in src/) and the worker entry,
      // which lives in a kernel folder but bootstraps the worker-only layers.
      'boundaries/files': [
        { pattern: ['src/index.ts', 'src/themes.ts'], category: 'sdk-entry' },
        { pattern: ['src/threading/worker-entry.ts', 'src/threading/worker-kernel.ts', 'src/threading/worker-stdio.ts'], category: 'worker-entry' },
      ],
      'boundaries/elements': [
        { type: 'sdk', pattern: 'src/sdk' },
        { type: 'shared', pattern: 'src/shared' },
        { type: 'vfs', pattern: 'src/vfs' },
        { type: 'threading', pattern: 'src/threading' },
        { type: 'network', pattern: 'src/network' },
        { type: 'packages', pattern: 'src/packages' },
        { type: 'persistence', pattern: 'src/persistence' },
        { type: 'engine', pattern: 'src/engine' },
        { type: 'polyfills', pattern: 'src/polyfills' },
        { type: 'shell', pattern: 'src/shell' },
      ],
    },
    rules: {
      'boundaries/dependencies': [
        2,
        {
          default: 'disallow',
          policies: [
            { from: { element: { type: 'shared' } }, allow: { to: { element: { types: ['shared'] } } } },
            { from: { element: { type: 'sdk' } }, allow: { to: { element: { types: ['sdk', 'shared', ...KERNEL] } } } },
            ...KERNEL.map((type) => ({
              from: { element: { type } },
              allow: { to: { element: { types: ['shared', ...KERNEL] } } },
            })),
            { from: { element: { type: 'engine' } }, allow: { to: { element: { types: ['shared', 'vfs', 'threading', 'persistence', 'engine', 'polyfills'] } } } },
            { from: { element: { type: 'polyfills' } }, allow: { to: { element: { types: ['shared', 'vfs', 'threading', 'persistence', 'engine', 'polyfills'] } } } },
            { from: { element: { type: 'shell' } }, allow: { to: { element: { types: ['shared', 'vfs', 'threading', 'engine', 'polyfills', 'shell'] } } } },
            { from: { file: { categories: 'sdk-entry' } }, allow: { to: { element: { types: ['sdk', 'shared', ...KERNEL] } } } },
            { from: { file: { categories: 'worker-entry' } }, allow: { to: { element: { types: ['shared', 'vfs', 'threading', 'engine', 'polyfills', 'shell', 'packages'] } } } },
          ],
        },
      ],
      'boundaries/no-unknown-files': 2,
      'import-x/no-default-export': 2,
      'import-x/no-cycle': [2, { ignoreExternal: true }],
    },
  },

  // ── Kernel: never evaluate code, never block (golden rule 2) ───────────────────────────
  {
    files: KERNEL_FILES,
    ignores: WORKER_FILES_IN_KERNEL_DIRS,
    rules: {
      'no-eval': 2,
      'no-implied-eval': 2,
      'no-new-func': 2,
      'no-restricted-syntax': [
        2,
        {
          selector: "CallExpression[callee.object.name='Atomics'][callee.property.name='wait']",
          message: 'Atomics.wait blocks; the main thread must never block (CLAUDE.md golden rule 2). Use Atomics.notify / waitAsync.',
        },
      ],
      'no-restricted-globals': [
        2,
        { name: 'eval', message: 'No eval on the main thread (02 §7.8).' },
      ],
    },
  },

  // ── Library code: TSDoc'd, typed, no console ───────────────────────────────────────────
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-console': 2,
      '@typescript-eslint/consistent-type-imports': 2,
      '@typescript-eslint/no-unused-vars': [2, { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
);
