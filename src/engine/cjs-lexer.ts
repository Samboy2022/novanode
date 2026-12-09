/**
 * CommonJS named-export detection for ESM interop (09 §4.4, S5.3 AC6).
 *
 * A regex port of the heuristics `cjs-module-lexer` (used by Node) applies:
 * - `exports.x = …`, `module.exports.x = …`, `exports['x'] = …`
 * - `Object.defineProperty(exports, 'x', …)` (also on `module.exports`)
 * - `module.exports = { a, b: c, 'd': e, ...require('m') }` (incl. esbuild's `0 && (module.exports = {…})`)
 * - re-exports: `module.exports = require('m')`, `__exportStar(require('m'), exports)`,
 *   `__export(require('m'))`, `...require('m')` inside a `module.exports = {}` literal.
 */

/** Names and re-export specifiers found in a CommonJS source. */
export interface CjsExports {
  exports: Set<string>;
  reexports: string[];
}

const IDENT = '[A-Za-z_$][\\w$]*';
const QUOTED = `'([^'\\\\\\n]+)'|"([^"\\\\\\n]+)"`;

const DOT_ASSIGN = new RegExp(`(?:^|[^.\\w$])(?:module\\s*\\.\\s*)?exports\\s*\\.\\s*(${IDENT})\\s*=[^=]`, 'g');
const BRACKET_ASSIGN = new RegExp(`(?:^|[^.\\w$])(?:module\\s*\\.\\s*)?exports\\s*\\[\\s*(?:${QUOTED})\\s*\\]\\s*=[^=]`, 'g');
const DEFINE_PROPERTY = new RegExp(
  `Object\\s*\\.\\s*defineProperty\\s*\\(\\s*(?:module\\s*\\.\\s*)?exports\\s*,\\s*(?:${QUOTED})`,
  'g',
);
const OBJECT_ASSIGN = /(?:^|[^.\w$])module\s*\.\s*exports\s*=\s*\{/g;
const REQUIRE_ASSIGN = new RegExp(`(?:^|[^.\\w$])module\\s*\\.\\s*exports\\s*=\\s*require\\s*\\(\\s*(?:${QUOTED})\\s*\\)`, 'g');
const EXPORT_STAR = new RegExp(`__export(?:Star)?\\s*\\(\\s*require\\s*\\(\\s*(?:${QUOTED})\\s*\\)`, 'g');
const SPREAD_REQUIRE = new RegExp(`^\\.\\.\\.\\s*require\\s*\\(\\s*(?:${QUOTED})\\s*\\)$`);
const PROP_NAME = new RegExp(`^(?:(${IDENT})|${QUOTED})\\s*(?::|$)`);

/** Reads the `{ … }` literal starting at `open` (index of `{`), returning its top-level entries. */
function objectLiteralEntries(source: string, open: number): string[] | null {
  let depth = 0;
  let quote = '';
  let entryStart = open + 1;
  const entries: string[] = [];
  for (let i = open; i < source.length; i++) {
    const c = source[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') {
      depth--;
      if (depth === 0) {
        entries.push(source.slice(entryStart, i).trim());
        return entries.filter(Boolean);
      }
    } else if (c === ',' && depth === 1) {
      entries.push(source.slice(entryStart, i).trim());
      entryStart = i + 1;
    }
  }
  return null;
}

/** Detects named exports and re-exports of a CommonJS module (`cjs-module-lexer` semantics). */
export function detectCjsExports(source: string): CjsExports {
  const exports = new Set<string>();
  const reexports: string[] = [];
  const pick = (m: RegExpExecArray, from = 1): string | undefined => m[from] ?? m[from + 1] ?? m[from + 2];

  for (const m of source.matchAll(DOT_ASSIGN)) exports.add(m[1]!);
  for (const m of source.matchAll(BRACKET_ASSIGN)) {
    const n = pick(m);
    if (n) exports.add(n);
  }
  for (const m of source.matchAll(DEFINE_PROPERTY)) {
    const n = pick(m);
    if (n) exports.add(n);
  }
  for (const m of source.matchAll(REQUIRE_ASSIGN)) {
    const n = pick(m);
    if (n) reexports.push(n);
  }
  for (const m of source.matchAll(EXPORT_STAR)) {
    const n = pick(m);
    if (n) reexports.push(n);
  }
  for (const m of source.matchAll(OBJECT_ASSIGN)) {
    const entries = objectLiteralEntries(source, m.index + m[0].length - 1);
    if (!entries) continue;
    for (const entry of entries) {
      const spread = SPREAD_REQUIRE.exec(entry);
      if (spread) {
        const n = pick(spread);
        if (n) reexports.push(n);
        continue;
      }
      const prop = PROP_NAME.exec(entry);
      const n = prop ? (prop[1] ?? prop[2] ?? prop[3]) : undefined;
      if (n) exports.add(n);
    }
  }
  return { exports, reexports };
}
