import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseJsx } from '../../../src/engine/jsx';
import { parseModule } from '../../../src/engine/module-transformer';
import { compileSource } from '../../../src/engine/source-pipeline';
import { TsStripError, stripTypeScript } from '../../../src/engine/strip-typescript';
import { engineWith } from './engine-helpers';

const DIR = fileURLToPath(new URL('../../fixtures/strip-ts/', import.meta.url));
const inputs = readdirSync(DIR).filter((f) => !f.includes('.golden.'));
const read = (f: string) => readFileSync(DIR + f, 'utf8');
const goldenName = (f: string) => f.replace(/\.(tsx?)$/, '.golden.$1');
/** Fixtures that only blank (no enum/namespace/param-property/import= transforms). */
const BLANK_ONLY = new Set(['annotations.ts', 'classes.ts', 'generics.ts', 'declarations.ts', 'component.tsx']);

describe('S5.4 TypeScriptStripper', () => {
  it.each(inputs)('golden %s: identical output, identical line count, valid JavaScript', (file) => {
    const src = read(file);
    const out = stripTypeScript(src, { jsx: file.endsWith('.tsx') });
    expect(out).toBe(read(goldenName(file)));
    expect(out.split('\n').length).toBe(src.split('\n').length);
    if (file.endsWith('.tsx')) parseJsx(out, true);
    else parseModule(out);
  });

  it.each([...BLANK_ONLY])('AC1 %s: every runtime character stays at the same offset (blanking only)', (file) => {
    const src = read(file);
    const out = stripTypeScript(src, { jsx: file.endsWith('.tsx') });
    expect(out.length).toBe(src.length);
    for (let i = 0; i < out.length; i++) {
      if (out[i] !== ' ') expect(out[i], `offset ${i}`).toBe(src[i]);
    }
  });

  it('AC2: enum, namespace, parameter properties and import = require run correctly', () => {
    const { engine } = engineWith({ '/project/t.ts': read('transforms.ts') });
    const mod = engine.createRequire('/project/x.js')('./t.ts') as { result: unknown };
    expect(mod.result).toEqual([5, 'Blue', 'DOWN', 3, 42, 'deep', 3, 5, 'b.txt']);
  });

  it('enum shapes match TypeScript (reverse mapping only for numeric members)', () => {
    const out = stripTypeScript("enum E { A, B = 'b', C = 10, D }\nexport const e = E;");
    const E = new Function(`${out.replace('export ', '')}; return e;`)() as Record<string, unknown>;
    expect(E).toEqual({ 0: 'A', A: 0, B: 'b', 10: 'C', C: 10, 11: 'D', D: 11 });
  });

  it('declare / type-only namespaces disappear; `export =` and decorators need the fallback', () => {
    expect(stripTypeScript('declare namespace N { const x: number }\nnamespace T { export type X = 1 }').trim()).toBe('');
    expect(() => stripTypeScript('export = foo;')).toThrow(TsStripError);
    expect(() => stripTypeScript('@dec class A {}')).toThrow(TsStripError);
    expect(() => stripTypeScript('class A { @dec m() {} }')).toThrow(TsStripError);
    expect(() => stripTypeScript('const x = <any>y;')).toThrow(TsStripError);
  });

  it('keeps JavaScript that only looks like TypeScript', () => {
    const js = 'const o = { a: 1, b: c ? d : e };\nlabel: for (;;) break label;\nswitch (x) { case 1: y = z ? 1 : 2; break; default: }\nconst r = a < b > (c);\nconst s = x! == y;\n';
    expect(stripTypeScript(js)).toBe(js.replace('a < b > (c)', `a ${' '.repeat(5)} (c)`).replace('x! ==', 'x  =='));
    const re = 'const re = /<a>[/]: as T/g.test(s) ? `t ${a}` : 1;';
    expect(stripTypeScript(re)).toBe(re);
  });

  it('AC3: decorators fall back to esbuild (with inline source map) and still run; usedFallback is set', async () => {
    let esbuild: typeof import('esbuild') | undefined;
    try {
      esbuild = await import('esbuild');
    } catch {
      esbuild = undefined;
    }
    if (!esbuild) return; // esbuild-wasm fallback is re-verified with the Phase 10 polyfill
    const tsFallback = {
      transformSync: (code: string, o: { loader: 'ts' | 'tsx'; sourcefile: string }) =>
        esbuild!.transformSync(code, { loader: o.loader, sourcefile: o.sourcefile, sourcemap: 'inline', target: 'es2022' }).code,
    };
    const src = "function tag(c: any, _ctx: ClassDecoratorContext) { c.tagged = true; }\n@tag\nexport class A { x: number = 1 }\nexport const tagged = (A as any).tagged;";
    const compiled = compileSource('/project/d.ts', src, 0, 'esm', { tsFallback });
    expect(compiled.usedFallback).toBe(true);
    const { engine } = engineWith({ '/project/d.mts': src }, { tsFallback });
    const ns = await engine.dynamicImport('./d.mts', '/project/x.js');
    expect(ns.tagged).toBe(true);
  });

  it('without a fallback, unsupported TypeScript is a SyntaxError that says why', () => {
    expect(() => compileSource('/project/d.ts', '@dec class A {}', 0, 'esm', {})).toThrow(/esbuild-wasm fallback/);
  });

  it('AC9: `.catch(handler)` is a call, not a catch clause — including typed arrow handlers', () => {
    // Regression: the stripper treated any paren after `catch` as a catch-clause parameter list, so
    // `p.catch((e: Error) => …)` failed with "Unexpected token in parameters". `.catch()` is
    // extremely common, so this broke ordinary packages.
    const cases: Array<[string, string]> = [
      ['iife catch', "(async () => { a(); })().catch((e) => { b(e); });"],
      ['typed handler', 'p.catch((e: Error) => { b(e.message); });'],
      ['chained', 'p.catch(h1).catch((e: unknown) => { g(e); });'],
      // A real catch clause must still be handled as one.
      ['clause', 'try { f(); } catch (e) { b(e); }'],
      ['optional binding', 'try { f(); } catch { g(); }'],
    ];
    for (const [name, src] of cases) {
      const out = stripTypeScript(src, {});
      // Whatever the shape, the result must parse as JavaScript and keep the line count.
      expect(() => parseModule(out), name).not.toThrow();
      expect(out.split('\n').length, name).toBe(src.split('\n').length);
    }

    // The typed handler's annotation is blanked, the handler body is untouched.
    expect(stripTypeScript('p.catch((e: Error) => { b(e); });', {})).toBe('p.catch((e       ) => { b(e); });');
  });

  it('perf spot-check (09 §8): strips a 1,000-line file quickly', () => {
    const chunk = read('annotations.ts') + read('classes.ts');
    let big = '';
    while (big.split('\n').length < 1000) big += chunk.replace(/\bBase\b/g, `Base${big.length}`).replace(/\bSquare\b/g, `Sq${big.length}`);
    stripTypeScript(big); // warm up (JIT + caches)

    // Best of three: a single sample is dominated by whatever GC pause happens to land on it, which
    // made this flake under a full suite run. The target is < 8 ms and this bound is the generous CI
    // one (BUILD-PLAN §0.5); the nightly perf job owns the hard target.
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      stripTypeScript(big);
      best = Math.min(best, performance.now() - t0);
    }
    expect(best).toBeLessThan(50);
  });
});
