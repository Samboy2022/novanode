import { defineConfig } from 'vite';
import { boundaryGuard } from './scripts/boundary-plugin.mjs';
import { computeBuildHash } from './scripts/build-hash.mjs';

const BUILD = computeBuildHash();

/** SDK build: `src/index.ts` → `dist/index.mjs`, `src/themes.ts` → `dist/themes.mjs` (06 §4). */
export default defineConfig({
  define: {
    __NN_BUILD__: JSON.stringify(BUILD),
  },
  plugins: [boundaryGuard()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    minify: false,
    sourcemap: true,
    lib: {
      entry: { index: 'src/index.ts', themes: 'src/themes.ts' },
      formats: ['es'],
      fileName: (_format, name) => `${name}.mjs`,
    },
    rolldownOptions: {
      output: { banner: `/*! novanode build ${BUILD} */` },
    },
  },
});
