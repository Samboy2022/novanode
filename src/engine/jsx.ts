/**
 * JSX transform (09 §4.3, FR-5.5, S5.4 AC4): `acorn-jsx` parse → `_jsx`/`_jsxs` calls (automatic
 * runtime, default) or `React.createElement` (classic, via pragma or `tsconfig.json`).
 *
 * Each element is replaced in place; the line breaks it covered are kept after the call, so code
 * after an element keeps its line numbers.
 */
import { Parser, type Options } from 'acorn';
import jsxPlugin from 'acorn-jsx';
import type { AnyNode } from './scope-analysis';
import { TextEdits, countNewlines } from './text-edits';

/** JSX runtime settings (pragmas override `tsconfig.json`, 09 §4.3). */
export interface JsxOptions {
  runtime: 'automatic' | 'classic';
  /** Automatic runtime package (`<importSource>/jsx-runtime`). */
  importSource: string;
  /** Classic factory and fragment. */
  factory: string;
  fragment: string;
}

/** Default: automatic runtime from `react`. */
export const DEFAULT_JSX: JsxOptions = { runtime: 'automatic', importSource: 'react', factory: 'React.createElement', fragment: 'React.Fragment' };

const JsxParser = Parser.extend(jsxPlugin());

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });
}

/** React's whitespace rule for JSX text children. */
function cleanJsxText(raw: string): string | null {
  const lines = raw.split(/\r\n|\n|\r/);
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.replace(/\t/g, ' ');
    if (i !== 0) line = line.replace(/^[ ]+/, '');
    if (i !== lines.length - 1) line = line.replace(/[ ]+$/, '');
    if (line) out += (out && i !== 0 ? ' ' : '') + line;
  }
  return out ? decodeEntities(out) : null;
}

/** Reads `@jsx`, `@jsxFrag`, `@jsxRuntime`, `@jsxImportSource` pragmas over `base`. */
export function jsxOptionsFromPragmas(source: string, base: JsxOptions = DEFAULT_JSX): JsxOptions {
  const opts = { ...base };
  const head = source.slice(0, 4096);
  const pick = (name: string) => new RegExp(`@${name}\\s+(\\S+)`).exec(head)?.[1];
  const runtime = pick('jsxRuntime');
  const factory = pick('jsx');
  const fragment = pick('jsxFrag');
  const importSource = pick('jsxImportSource');
  if (factory) {
    opts.factory = factory;
    opts.runtime = 'classic';
  }
  if (fragment) opts.fragment = fragment;
  if (importSource) {
    opts.importSource = importSource;
    opts.runtime = 'automatic';
  }
  if (runtime === 'classic' || runtime === 'automatic') opts.runtime = runtime;
  return opts;
}

/** Maps `tsconfig.json` `compilerOptions` to {@link JsxOptions}. */
export function jsxOptionsFromTsconfig(compilerOptions: Record<string, unknown> | undefined): JsxOptions {
  const opts = { ...DEFAULT_JSX };
  if (!compilerOptions) return opts;
  if (compilerOptions.jsx === 'react') opts.runtime = 'classic';
  if (typeof compilerOptions.jsxFactory === 'string') opts.factory = compilerOptions.jsxFactory;
  if (typeof compilerOptions.jsxFragmentFactory === 'string') opts.fragment = compilerOptions.jsxFragmentFactory;
  if (typeof compilerOptions.jsxImportSource === 'string') opts.importSource = compilerOptions.jsxImportSource;
  return opts;
}

/** Quick check used before trying a JSX parse of a `.js` file (09 §4.1). */
export function mightContainJsx(source: string): boolean {
  return /(?:return|[(=?:,[{]|=>|&&|\|\|)\s*<[A-Za-z>]/.test(source);
}

const isJsx = (n: AnyNode): boolean => n.type === 'JSXElement' || n.type === 'JSXFragment';

class JsxGenerator {
  used = false;
  constructor(
    private readonly src: string,
    private readonly opts: JsxOptions,
  ) {}

  /** Source of `[start, end)` with nested JSX inside `node` replaced. */
  text(node: AnyNode): string {
    if (isJsx(node)) return this.element(node);
    const inner: AnyNode[] = [];
    collectJsx(node, inner);
    if (inner.length === 0) return this.src.slice(node.start, node.end);
    let out = '';
    let at = node.start;
    for (const n of inner) {
      out += this.src.slice(at, n.start) + this.element(n);
      at = n.end;
    }
    return out + this.src.slice(at, node.end);
  }

  private tagName(name: AnyNode): string {
    if (name.type === 'JSXIdentifier') {
      const n = name.name as string;
      return /^[a-z]/.test(n) || n.includes('-') ? JSON.stringify(n) : n;
    }
    if (name.type === 'JSXMemberExpression') return `${this.tagName(name.object as AnyNode).replace(/"/g, '')}.${(name.property as AnyNode).name as string}`;
    return JSON.stringify(`${(name.namespace as AnyNode).name as string}:${(name.name as AnyNode).name as string}`);
  }

  private children(node: AnyNode): string[] {
    const out: string[] = [];
    for (const c of node.children as AnyNode[]) {
      if (c.type === 'JSXText') {
        const t = cleanJsxText(c.value as string);
        if (t !== null) out.push(JSON.stringify(t));
      } else if (c.type === 'JSXExpressionContainer') {
        if ((c.expression as AnyNode).type !== 'JSXEmptyExpression') out.push(this.text(c.expression as AnyNode));
      } else if (c.type === 'JSXSpreadChild') {
        out.push(`...${this.text(c.expression as AnyNode)}`);
      } else {
        out.push(this.element(c));
      }
    }
    return out;
  }

  element(node: AnyNode): string {
    this.used = true;
    const classic = this.opts.runtime === 'classic';
    const isFragment = node.type === 'JSXFragment';
    const type = isFragment ? (classic ? this.opts.fragment : '_Fragment') : this.tagName((node.openingElement as AnyNode).name as AnyNode);
    const props: string[] = [];
    let key: string | null = null;
    if (!isFragment) {
      for (const a of (node.openingElement as AnyNode).attributes as AnyNode[]) {
        if (a.type === 'JSXSpreadAttribute') {
          props.push(`...${this.text(a.argument as AnyNode)}`);
          continue;
        }
        const nameNode = a.name as AnyNode;
        const name = nameNode.type === 'JSXNamespacedName' ? `${(nameNode.namespace as AnyNode).name as string}:${(nameNode.name as AnyNode).name as string}` : (nameNode.name as string);
        const v = a.value as AnyNode | null;
        let value = 'true';
        if (v?.type === 'Literal') value = JSON.stringify(decodeEntities(v.value as string));
        else if (v?.type === 'JSXExpressionContainer') value = this.text(v.expression as AnyNode);
        else if (v) value = this.element(v);
        if (name === 'key' && !classic) key = value;
        else props.push(`${/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)}: ${value}`);
      }
    }
    const kids = this.children(node);
    if (classic) {
      const p = props.length > 0 ? `{${props.join(', ')}}` : 'null';
      return `${this.opts.factory}(${[type, p, ...kids].join(', ')})`;
    }
    if (kids.length === 1) props.push(`children: ${kids[0]}`);
    else if (kids.length > 1) props.push(`children: [${kids.join(', ')}]`);
    const fn = kids.length > 1 ? '_jsxs' : '_jsx';
    return `${fn}(${type}, {${props.join(', ')}}${key !== null ? `, ${key}` : ''})`;
  }
}

function collectJsx(node: AnyNode, out: AnyNode[]): void {
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
    const v = node[key];
    const list = Array.isArray(v) ? v : [v];
    for (const c of list) {
      if (c === null || typeof c !== 'object' || typeof (c as AnyNode).type !== 'string') continue;
      if (isJsx(c as AnyNode)) out.push(c as AnyNode);
      else collectJsx(c as AnyNode, out);
    }
  }
}

/** Parses `source` with JSX syntax enabled. */
export function parseJsx(source: string, module: boolean): AnyNode {
  const options: Options = {
    ecmaVersion: 'latest',
    sourceType: module ? 'module' : 'script',
    allowHashBang: true,
    allowReturnOutsideFunction: !module,
    locations: true,
  };
  return JsxParser.parse(source, options) as unknown as AnyNode;
}

/** Transforms JSX in `source`; `module` selects how the automatic runtime is imported. */
export function transformJsx(source: string, module: boolean, opts: JsxOptions = DEFAULT_JSX, program?: AnyNode): string {
  const ast = program ?? parseJsx(source, module);
  const options = jsxOptionsFromPragmas(source, opts);
  const gen = new JsxGenerator(source, options);
  const edits = new TextEdits(source);
  const top: AnyNode[] = [];
  collectJsx(ast, top);
  for (const n of top) {
    const text = gen.element(n);
    const pad = countNewlines(source.slice(n.start, n.end)) - countNewlines(text);
    edits.replace(n.start, n.end, text + '\n'.repeat(Math.max(0, pad)));
  }
  if (gen.used && options.runtime === 'automatic') {
    const rt = JSON.stringify(`${options.importSource}/jsx-runtime`);
    const header = module
      ? `import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from ${rt};`
      : `var _jsxRuntime = require(${rt}), _jsx = _jsxRuntime.jsx, _jsxs = _jsxRuntime.jsxs, _Fragment = _jsxRuntime.Fragment;`;
    // After a directive prologue (`"use strict"`) so the directive stays first.
    const first = (ast.body as AnyNode[])[0];
    const at = first && first.type === 'ExpressionStatement' && typeof first.directive === 'string' ? first.end : 0;
    edits.insert(at, header);
  }
  return edits.apply();
}
