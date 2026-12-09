import { describe, expect, it } from 'vitest';
import { detectCjsExports } from '../../../src/engine/cjs-lexer';
import { DEFAULT_JSX, jsxOptionsFromPragmas, jsxOptionsFromTsconfig, mightContainJsx, transformJsx } from '../../../src/engine/jsx';
import { looksLikeEsm, stripHashbang, transformCjs, transformEsm } from '../../../src/engine/module-transformer';
import { TextEdits, blankText } from '../../../src/engine/text-edits';

const lines = (s: string) => s.split('\n').length;

describe('S5.3 ModuleTransformer (golden)', () => {
  it('imports become namespace member accesses; declarations blanked; prefix on line 1', () => {
    const src = "import def, { a as b, c } from './m.js';\nimport * as ns from 'pkg';\nimport 'side';\nexport const x = b + c + def + ns.y;\n";
    const out = transformEsm(src);
    expect(out.imports).toEqual(['./m.js', 'pkg', 'side']);
    expect(out.hasTLA).toBe(false);
    expect(out.code).toBe(
      '"use strict";var __m0=__import("./m.js"),__m1=__import("pkg"),__m2=__import("side");__export("x",()=>x);yield;' +
        `${' '.repeat(40)}\n${' '.repeat(26)}\n${' '.repeat(14)}\n       const x = __m0.a + __m0.c + __m0.default + __m1.y;\n`,
    );
    expect(lines(out.code)).toBe(lines(src));
    expect(out.line1Offset).toBe(out.code.indexOf('yield;') + 'yield;'.length);
  });

  it('scope analysis: shadowed names are not rewritten; shorthand properties expand', () => {
    const src = [
      "import { v, f } from './m';",
      'function g(v) { return v; }',
      'const h = (f) => f;',
      'try {} catch (v) { v; }',
      'for (const v of []) v;',
      'class K { v = 1; m() { return this.v + v; } }',
      'const o = { v, w: f, [v]: 1 };',
      'label: { v; }',
      'switch (1) { case 1: { let f = 2; f; } }',
      'const { v: renamed = v } = {};',
      'export { v as vv, f };',
    ].join('\n');
    const out = transformEsm(src).code;
    expect(out).toContain('function g(v) { return v; }');
    expect(out).toContain('const h = (f) => f;');
    expect(out).toContain('catch (v) { v; }');
    expect(out).toContain('for (const v of []) v;');
    expect(out).toContain('m() { return this.v + __m0.v; }');
    expect(out).toContain('const o = { v: __m0.v, w: __m0.f, [__m0.v]: 1 };');
    expect(out).toContain('label: { __m0.v; }');
    expect(out).toContain('let f = 2; f;');
    expect(out).toContain('const { v: renamed = __m0.v } = {};');
    expect(out).toContain('__export("vv",()=>__m0.v);__export("f",()=>__m0.f);');
  });

  it('export forms, import.meta, import(), TLA detection', () => {
    const out = transformEsm(
      "export default async function () {}\nexport function* gen() {}\nexport * from './a';\nexport * as b from './b';\nexport { c as default2 } from './c';\nconst m = import.meta.url;\nconst p = import('./d');\nawait p;\nfor await (const x of []) {}\n",
    );
    expect(out.hasTLA).toBe(true);
    expect(out.imports).toEqual(['./a', './b', './c']);
    expect(out.code).toContain('async function  __default() {}');
    expect(out.code).toContain('Object.defineProperty(__default,"name",{value:"default"});');
    expect(out.code).toContain('__export("b",()=>__m1);');
    expect(out.code).toContain('__export("default2",()=>__m2["c"]);');
    expect(out.code).toContain('__exportStar(__m0);');
    expect(out.code).toContain('const m = __importMeta.url;');
    expect(out.code).toContain("const p = __dynamicImport('./d');");
    const nested = transformEsm('async function f() { await 1; }\nclass A { static { } x = async () => { await 2; } }');
    expect(nested.hasTLA).toBe(false);
  });

  it('CommonJS: only import() is rewritten; hashbang blanked; ESM detection (Node 22.12)', () => {
    expect(transformCjs('module.exports = 1;').code).toBe('module.exports = 1;');
    expect(transformCjs("const x = import('y');").code).toBe("const x = __dynamicImport('y');");
    expect(transformCjs("broken( import('y')").code).toBe("broken( import('y')");
    expect(stripHashbang('#!/usr/bin/env node\nx')).toBe(`//${' '.repeat(17)}\nx`);
    expect(looksLikeEsm("import x from 'y';")).toBe(true);
    expect(looksLikeEsm('await Promise.resolve(1);')).toBe(true);
    expect(looksLikeEsm('const meta = import.meta;')).toBe(true);
    expect(looksLikeEsm("const x = require('y');")).toBe(false);
    expect(looksLikeEsm('const importer = 1; function exported() {}')).toBe(false);
    expect(looksLikeEsm('import x from')).toBe(false);
  });
});

describe('text edits', () => {
  it('blanks keep line breaks; containing edits win; inserts keep order', () => {
    expect(blankText('a\r\nb c')).toBe(' \r\n   ');
    const e = new TextEdits('0123456789');
    e.blank(2, 4);
    e.blank(2, 8);
    e.insert(2, '<');
    e.insert(2, '>');
    e.replace(9, 10, 'X');
    expect(e.apply()).toBe('01<>      8X');
    const k = new TextEdits('ab\ncd\nef');
    k.replaceKeepLines(0, 7, 'Z');
    expect(k.apply()).toBe('Z\n\nf');
  });
});

describe('S5.4 JSX (09 §4.3)', () => {
  it('AC4: automatic runtime by default; lines preserved; keys, spreads, entities, fragments', () => {
    const src = '"use strict";\nconst a = <div id="x" key={k} {...rest}>\n  Hi &amp; {name}\n  <A.B flag />\n</div>;\nconst f = <>{list}</>;\n';
    const out = transformJsx(src, false);
    expect(lines(out)).toBe(lines(src));
    expect(out.startsWith('"use strict";var _jsxRuntime = require("react/jsx-runtime")')).toBe(true);
    expect(out).toContain('_jsxs("div", {id: "x", ...rest, children: ["Hi & ", name, _jsx(A.B, {flag: true})]}, k)');
    expect(out).toContain('_jsx(_Fragment, {children: list})');
    const esm = transformJsx('export const x = <a />;', true);
    expect(esm).toContain('import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";');
  });

  it('classic runtime via pragma or tsconfig; importSource; .js heuristic', () => {
    expect(transformJsx('/** @jsx h */\nx = <p a="1">t</p>;', false)).toContain('h("p", {a: "1"}, "t")');
    expect(transformJsx('/** @jsxRuntime classic */\nx = <></>;', false)).toContain('React.createElement(React.Fragment, null)');
    const classic = jsxOptionsFromTsconfig({ jsx: 'react', jsxFactory: 'h', jsxFragmentFactory: 'F' });
    expect(classic).toEqual({ runtime: 'classic', importSource: 'react', factory: 'h', fragment: 'F' });
    expect(jsxOptionsFromTsconfig({ jsx: 'react-jsx', jsxImportSource: 'preact' }).importSource).toBe('preact');
    expect(jsxOptionsFromPragmas('/** @jsxImportSource solid-js */', DEFAULT_JSX).importSource).toBe('solid-js');
    expect(transformJsx('/** @jsxImportSource preact */\nx = <a/>;', true)).toContain('from "preact/jsx-runtime"');
    expect(mightContainJsx('return <div/>')).toBe(true);
    expect(mightContainJsx('if (a < b) c();')).toBe(false);
  });
});

describe('S5.3 AC6 CommonJS export lexer (cjs-module-lexer heuristics)', () => {
  it('detects named exports and re-exports', () => {
    const r = detectCjsExports(
      [
        'exports.a = 1;',
        'module.exports.b = 2;',
        "exports['c-d'] = 3;",
        "Object.defineProperty(exports, 'e', { get() {} });",
        "Object.defineProperty(exports, '__esModule', { value: true });",
        "module.exports = { f, g: 1, 'h': 2, ...require('./spread'), i() {} };",
        "0 && (module.exports = { j, k });",
        "__exportStar(require('./star'), exports);",
        'exports.notThis == 1;',
        'other.exports.nope = 1;',
      ].join('\n'),
    );
    expect([...r.exports].sort()).toEqual(['__esModule', 'a', 'b', 'c-d', 'e', 'f', 'g', 'h', 'j', 'k']);
    expect(r.reexports).toEqual(['./star', './spread']);
    expect(detectCjsExports("module.exports = require('./other');").reexports).toEqual(['./other']);
  });
});
