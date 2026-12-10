import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boundaryGuard, checkSdkBoundary } from '../../../scripts/boundary-plugin.mjs';

const root = process.cwd();
const ARTIFACTS = [
  'dist/index.mjs',
  'dist/public/host/__worker__.js',
  'dist/public/preview/__runtime_sw__.js',
  'dist/public/preview/__nn_relay__.html',
];

describe('S1.1 build outputs', () => {
  let buildHash = '';

  beforeAll(() => {
    execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'pipe' });
    buildHash = JSON.parse(readFileSync(join(root, 'dist/build.json'), 'utf8')).build;
  }, 240_000);

  it('AC1: npm run build produces the SDK, worker, SW and relay artifacts', () => {
    for (const file of ARTIFACTS) expect(existsSync(join(root, file)), file).toBe(true);
  });

  it('AC2: every artifact contains the same __NN_BUILD__ hash', () => {
    expect(buildHash).toMatch(/^[0-9a-f]{12}$/);
    for (const file of ARTIFACTS) {
      const text = readFileSync(join(root, file), 'utf8');
      const found = [...text.matchAll(/novanode build ([0-9a-f]+)/g)].map((m) => m[1]);
      expect(found.length, file).toBeGreaterThan(0);
      expect(new Set(found), file).toEqual(new Set([buildHash]));
    }
  });

  it('AC3: dist/index.d.ts exports Runtime, NovaError and the public types', () => {
    const entry = join(root, 'dist/index.d.ts');
    const program = ts.createProgram([entry], { noEmit: true, skipLibCheck: true });
    const checker = program.getTypeChecker();
    const source = program.getSourceFile(entry);
    expect(source).toBeDefined();
    const moduleSymbol = checker.getSymbolAtLocation(source!);
    const names = checker.getExportsOfModule(moduleSymbol!).map((s) => s.getName());
    expect(names).toEqual(
      expect.arrayContaining(['Runtime', 'NovaError', 'NovaErrorJSON', 'BootOptions', 'RuntimeState', 'PreviewMode']),
    );
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
    // `createProgram` type-checks the whole declaration graph, which takes seconds on a loaded
    // machine; the default 5 s timeout does not fit that, so it is raised explicitly here rather
    // than left to flake.
  }, 30_000);
});

describe('S1.1 boundary rule fails the build', () => {
  let fixture = '';

  const write = (rel: string, content: string) => {
    const full = join(fixture, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };

  const buildFixture = (entry: string) =>
    build({
      configFile: false,
      root: fixture,
      logLevel: 'silent',
      plugins: [boundaryGuard({ root: fixture })],
      build: { write: false, lib: { entry: join(fixture, entry), formats: ['es'], fileName: 'out' } },
    });

  beforeAll(() => {
    fixture = mkdtempSync(join(tmpdir(), 'nn-boundary-'));
    write('src/engine/x.ts', 'export const x = 1;\n');
    write('src/polyfills/p.ts', 'export const p = 2;\n');
    write('src/shared/s.ts', 'export const s = 3;\n');
    write('src/sdk/bad-engine.ts', "import { x } from '../engine/x';\nexport const y = x;\n");
    write('src/sdk/bad-polyfills.ts', "import { p } from '../polyfills/p';\nexport const y = p;\n");
    write('src/sdk/good.ts', "import { s } from '../shared/s';\nexport const y = s;\n");
  });

  afterAll(() => rmSync(fixture, { recursive: true, force: true }));

  it('AC4: an src/sdk file importing src/engine fails the build', async () => {
    await expect(buildFixture('src/sdk/bad-engine.ts')).rejects.toThrow(/Boundary violation/);
  });

  it('AC4: an src/sdk file importing src/polyfills fails the build', async () => {
    await expect(buildFixture('src/sdk/bad-polyfills.ts')).rejects.toThrow(/Boundary violation/);
  });

  it('AC4: allowed imports (sdk → shared) still build', async () => {
    await expect(buildFixture('src/sdk/good.ts')).resolves.toBeDefined();
  });

  it('AC4: the rule only targets sdk importers', () => {
    expect(checkSdkBoundary('src/sdk/runtime.ts', 'src/engine/resolver.ts')).toMatch(/Boundary violation/);
    expect(checkSdkBoundary('src/index.ts', 'src/shell/parser.ts')).toMatch(/Boundary violation/);
    expect(checkSdkBoundary('src/sdk/runtime.ts', 'src/vfs/memory-volume.ts')).toBeNull();
    expect(checkSdkBoundary('src/threading/worker-entry.ts', 'src/engine/resolver.ts')).toBeNull();
  });
});
