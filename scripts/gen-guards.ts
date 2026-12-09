/**
 * `npm run gen:guards` (ADR 0005, 08 §8.3, S1.4): generates `src/shared/protocol.guards.ts` from the
 * message unions in `src/shared/protocol.ts`.
 *
 * Every generated guard:
 *  - accepts only plain objects (prototype `Object.prototype` or `null`), arrays, and the listed
 *    binary/port types;
 *  - rejects unknown keys (and therefore `__proto__` / `constructor` / `prototype`), and checks
 *    `unknown` payloads for those keys at any depth;
 *  - enforces size caps: strings ≤ 1 MiB, `url` fields ≤ 8 KiB, `headers` ≤ 256 pairs, arrays ≤ 65,536,
 *    `Uint8Array` ≤ 64 MiB, nesting ≤ 32 levels.
 * Unsupported TypeScript constructs fail generation, which keeps the protocol in the supported subset.
 *
 *   npm run gen:guards            # write the file
 *   npm run gen:guards -- --check # exit 1 if the committed file is stale
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();
const PROTOCOL = join(ROOT, 'src/shared/protocol.ts');
const OUT = join(ROOT, 'src/shared/protocol.guards.ts');

/** Exported unions that get a public `is<Name>` guard. */
export const ENTRY_TYPES = [
  'KernelToWorker',
  'WorkerToKernel',
  'SwToKernel',
  'KernelToSw',
  'RelayToHost',
  'HostToRelay',
  'RelayToSw',
  'SwToRelay',
  'PreviewToHost',
  'HostToPreview',
  'LazyFsRequest',
  'LazyFsResponse',
] as const;

type Decl = ts.InterfaceDeclaration | ts.TypeAliasDeclaration;

/** Collects interface/type declarations from protocol.ts and the local files it imports. */
function collectDeclarations(entry: string): Map<string, Decl> {
  const decls = new Map<string, Decl>();
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
    for (const stmt of sf.statements) {
      if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) decls.set(stmt.name.text, stmt);
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.moduleSpecifier.text.startsWith('.')) {
        visit(resolve(dirname(file), `${stmt.moduleSpecifier.text}.ts`));
      }
    }
  };
  visit(entry);
  return decls;
}

class Generator {
  private readonly helpers: string[] = [];
  private readonly named = new Map<string, string>();
  private counter = 0;

  constructor(private readonly decls: Map<string, Decl>) {}

  fail(node: ts.Node, why: string): never {
    const sf = node.getSourceFile();
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
    throw new Error(`gen-guards: ${why} at ${sf.fileName}:${line + 1}: ${node.getText()}`);
  }

  /** Function name validating the named type (generated once). */
  namedGuard(name: string, at: ts.Node): string {
    const existing = this.named.get(name);
    if (existing) return existing;
    const decl = this.decls.get(name);
    if (!decl) this.fail(at, `unknown type "${name}"`);
    const fn = `t_${name}`;
    this.named.set(name, fn);
    const body = ts.isInterfaceDeclaration(decl)
      ? this.objectExpr(decl.members, 'v', 'd')
      : this.expr(decl.type, 'v', 'd');
    this.helpers.push(`function ${fn}(v: unknown, d: number): boolean {\n  return ${body};\n}`);
    return fn;
  }

  private helper(prefix: string, body: string): string {
    const fn = `${prefix}${++this.counter}`;
    this.helpers.push(`function ${fn}(v: unknown, d: number): boolean {\n${body}\n}`);
    return fn;
  }

  /** Boolean expression checking value `v` (at depth `d`) against `node`. `field` sets size caps. */
  expr(node: ts.TypeNode, v: string, d: string, field?: string): string {
    switch (node.kind) {
      case ts.SyntaxKind.StringKeyword:
        return `isStr(${v}, ${field === 'url' ? 'MAX_URL_LENGTH' : 'MAX_MESSAGE_STRING'})`;
      case ts.SyntaxKind.NumberKeyword:
        return `isNum(${v})`;
      case ts.SyntaxKind.BooleanKeyword:
        return `typeof ${v} === 'boolean'`;
      case ts.SyntaxKind.UnknownKeyword:
        return `isSafeUnknown(${v}, ${d})`;
      case ts.SyntaxKind.UndefinedKeyword:
        return `${v} === undefined`;
      case ts.SyntaxKind.ParenthesizedType:
        return this.expr((node as ts.ParenthesizedTypeNode).type, v, d, field);
      case ts.SyntaxKind.LiteralType: {
        const lit = (node as ts.LiteralTypeNode).literal;
        if (lit.kind === ts.SyntaxKind.NullKeyword) return `${v} === null`;
        if (lit.kind === ts.SyntaxKind.TrueKeyword) return `${v} === true`;
        if (lit.kind === ts.SyntaxKind.FalseKeyword) return `${v} === false`;
        if (ts.isStringLiteral(lit)) return `${v} === ${JSON.stringify(lit.text)}`;
        if (ts.isNumericLiteral(lit)) return `${v} === ${lit.text}`;
        return this.fail(node, 'unsupported literal');
      }
      case ts.SyntaxKind.UnionType:
        return this.unionExpr(node as ts.UnionTypeNode, v, d, field);
      case ts.SyntaxKind.ArrayType:
        return this.arrayExpr((node as ts.ArrayTypeNode).elementType, v, d, field);
      case ts.SyntaxKind.TupleType: {
        const elems = (node as ts.TupleTypeNode).elements;
        const fn = this.helper(
          'tup',
          `  if (!Array.isArray(v) || v.length !== ${elems.length}) return false;\n` +
            elems.map((e, i) => `  if (!(${this.expr(e as ts.TypeNode, `v[${i}]`, 'd + 1')})) return false;`).join('\n') +
            '\n  return true;',
        );
        return `${fn}(${v}, ${d})`;
      }
      case ts.SyntaxKind.TypeLiteral: {
        const fn = this.helper('obj', `  return ${this.objectExpr((node as ts.TypeLiteralNode).members, 'v', 'd')};`);
        return `${fn}(${v}, ${d})`;
      }
      case ts.SyntaxKind.TypeReference:
        return this.referenceExpr(node as ts.TypeReferenceNode, v, d, field);
      default:
        return this.fail(node, `unsupported type syntax (${ts.SyntaxKind[node.kind]})`);
    }
  }

  private referenceExpr(node: ts.TypeReferenceNode, v: string, d: string, field?: string): string {
    const name = node.typeName.getText();
    const args = node.typeArguments ?? [];
    switch (name) {
      case 'Uint8Array':
        return `isBytes(${v})`;
      case 'ArrayBuffer':
        return `${v} instanceof ArrayBuffer`;
      case 'SharedArrayBuffer':
        return `isSab(${v})`;
      case 'MessagePort':
        return `isPort(${v})`;
      case 'Array':
        if (args.length !== 1) this.fail(node, 'Array needs one type argument');
        return this.arrayExpr(args[0]!, v, d, field);
      case 'Record': {
        if (args.length !== 2 || args[0]!.kind !== ts.SyntaxKind.StringKeyword) this.fail(node, 'only Record<string, T> is supported');
        const fn = this.helper(
          'rec',
          `  if (!isPlain(v) || d > MAX_MESSAGE_DEPTH) return false;\n` +
            `  const keys = Object.keys(v);\n` +
            `  if (keys.length > MAX_MESSAGE_ARRAY || Object.getOwnPropertySymbols(v).length > 0) return false;\n` +
            `  for (const k of keys) {\n` +
            `    if (FORBIDDEN_KEYS.has(k) || !isStr(k, MAX_MESSAGE_STRING)) return false;\n` +
            `    if (!(${this.expr(args[1]!, '(v as Record<string, unknown>)[k]', 'd + 1')})) return false;\n` +
            `  }\n  return true;`,
        );
        return `${fn}(${v}, ${d})`;
      }
      default:
        if (args.length > 0) this.fail(node, `generic type "${name}" is not supported`);
        return `${this.namedGuard(name, node)}(${v}, ${d})`;
    }
  }

  private arrayExpr(elem: ts.TypeNode, v: string, d: string, field?: string): string {
    const cap = field === 'headers' ? 'MAX_HEADER_PAIRS' : 'MAX_MESSAGE_ARRAY';
    const fn = this.helper(
      'arr',
      `  if (!Array.isArray(v) || v.length > ${cap} || d > MAX_MESSAGE_DEPTH) return false;\n` +
        `  for (let i = 0; i < v.length; i++) if (!(${this.expr(elem, 'v[i]', 'd + 1')})) return false;\n` +
        `  return true;`,
    );
    return `${fn}(${v}, ${d})`;
  }

  /** Unions of object literals that share a literal discriminant become a `switch`. */
  private unionExpr(node: ts.UnionTypeNode, v: string, d: string, field?: string): string {
    const members = node.types.map((t) => this.resolveLiteralObject(t));
    const key = members.every((m) => m) ? this.discriminant(members as ts.NodeArray<ts.TypeElement>[]) : undefined;
    if (!key) return `(${node.types.map((t) => this.expr(t, v, d, field)).join(' || ')})`;
    const cases: string[] = [];
    node.types.forEach((t, i) => {
      const check = this.expr(t, 'v', 'd');
      for (const lit of this.literalsOf(members[i]!, key)) cases.push(`    case ${JSON.stringify(lit)}: return ${check};`);
    });
    const fn = this.helper(
      'uni',
      `  if (!isPlain(v)) return false;\n  switch ((v as Record<string, unknown>)[${JSON.stringify(key)}]) {\n${cases.join('\n')}\n    default: return false;\n  }`,
    );
    return `${fn}(${v}, ${d})`;
  }

  private resolveLiteralObject(t: ts.TypeNode): ts.NodeArray<ts.TypeElement> | undefined {
    if (ts.isTypeLiteralNode(t)) return t.members;
    if (ts.isTypeReferenceNode(t) && !t.typeArguments) {
      const decl = this.decls.get(t.typeName.getText());
      if (decl && ts.isInterfaceDeclaration(decl)) return decl.members;
      if (decl && ts.isTypeAliasDeclaration(decl) && ts.isTypeLiteralNode(decl.type)) return decl.type.members;
    }
    return undefined;
  }

  private literalsOf(members: ts.NodeArray<ts.TypeElement>, key: string): string[] {
    const prop = members.find((m) => ts.isPropertySignature(m) && m.name.getText() === key) as ts.PropertySignature | undefined;
    if (!prop?.type || prop.questionToken) return [];
    const lits = (t: ts.TypeNode): string[] => {
      if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) return [t.literal.text];
      if (ts.isUnionTypeNode(t)) return t.types.flatMap(lits);
      if (ts.isTypeReferenceNode(t)) {
        const decl = this.decls.get(t.typeName.getText());
        if (decl && ts.isTypeAliasDeclaration(decl)) return lits(decl.type);
      }
      return [];
    };
    return lits(prop.type);
  }

  private discriminant(members: ts.NodeArray<ts.TypeElement>[]): string | undefined {
    for (const key of ['type', 'kind', 'op']) {
      const all = members.map((m) => this.literalsOf(m, key));
      if (all.every((l) => l.length > 0) && new Set(all.flat()).size === all.flat().length) return key;
    }
    return undefined;
  }

  /** Expression validating an object with the given members (unknown keys rejected). */
  objectExpr(members: ts.NodeArray<ts.TypeElement>, v: string, d: string): string {
    const props = members.map((m) => {
      if (!ts.isPropertySignature(m) || !m.type) return this.fail(m, 'only property signatures are supported');
      return { name: m.name.getText().replace(/^['"]|['"]$/g, ''), optional: !!m.questionToken, type: m.type };
    });
    const allowed = JSON.stringify(props.map((p) => p.name));
    const lines = [
      `  if (!isPlain(v) || d > MAX_MESSAGE_DEPTH || !onlyKeys(v, ${allowed})) return false;`,
      `  const o = v as Record<string, unknown>;`,
    ];
    for (const p of props) {
      const access = `o[${JSON.stringify(p.name)}]`;
      const check = this.expr(p.type, access, 'd + 1', p.name);
      lines.push(
        p.optional
          ? `  if (${access} !== undefined && !(${check})) return false;`
          : `  if (!Object.hasOwn(o, ${JSON.stringify(p.name)}) || !(${check})) return false;`,
      );
    }
    lines.push('  return true;');
    const fn = this.helper('obj', lines.join('\n'));
    return `${fn}(${v}, ${d})`;
  }

  helperSource(): string {
    return this.helpers.join('\n\n');
  }
}

const PRELUDE = `/* eslint-disable */
// GENERATED by scripts/gen-guards.ts from src/shared/protocol.ts — DO NOT EDIT.
// Regenerate with \`npm run gen:guards\` and commit the result (CLAUDE.md golden rule 4, ADR 0005).
import {
  MAX_HEADER_PAIRS,
  MAX_MESSAGE_ARRAY,
  MAX_MESSAGE_BYTES,
  MAX_MESSAGE_DEPTH,
  MAX_MESSAGE_STRING,
  MAX_URL_LENGTH,
} from './constants';
import type { __TYPES__ } from './protocol';

/** Keys that are never allowed in a protocol message, at any depth (16 T5). */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlain(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function onlyKeys(v: object, allowed: readonly string[]): boolean {
  if (Object.getOwnPropertySymbols(v).length > 0) return false;
  for (const k of Object.keys(v)) if (FORBIDDEN_KEYS.has(k) || !allowed.includes(k)) return false;
  return true;
}

function isStr(v: unknown, max: number): boolean {
  return typeof v === 'string' && v.length <= max;
}

function isNum(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v);
}

function isBytes(v: unknown): boolean {
  return v instanceof Uint8Array && v.byteLength <= MAX_MESSAGE_BYTES;
}

function isSab(v: unknown): boolean {
  return typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer;
}

function isPort(v: unknown): boolean {
  return typeof MessagePort !== 'undefined' && v instanceof MessagePort;
}

/** \`unknown\` payloads: anything structured-clonable, but no forbidden keys and bounded depth/size. */
function isSafeUnknown(v: unknown, d: number): boolean {
  if (d > MAX_MESSAGE_DEPTH) return false;
  if (typeof v === 'string') return v.length <= MAX_MESSAGE_STRING;
  if (typeof v !== 'object' || v === null) return typeof v !== 'function' && typeof v !== 'symbol';
  if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer || v instanceof Date || v instanceof RegExp) return true;
  if (Array.isArray(v)) {
    if (v.length > MAX_MESSAGE_ARRAY) return false;
    for (const e of v) if (!isSafeUnknown(e, d + 1)) return false;
    return true;
  }
  if (v instanceof Map) {
    for (const [k, e] of v) if (!isSafeUnknown(k, d + 1) || !isSafeUnknown(e, d + 1)) return false;
    return true;
  }
  if (v instanceof Set) {
    for (const e of v) if (!isSafeUnknown(e, d + 1)) return false;
    return true;
  }
  if (!isPlain(v)) return false;
  if (Object.getOwnPropertySymbols(v).length > 0) return false;
  for (const k of Object.keys(v)) {
    if (FORBIDDEN_KEYS.has(k) || !isSafeUnknown((v as Record<string, unknown>)[k], d + 1)) return false;
  }
  return true;
}
`;

/** Generates the guards file contents. */
export function generate(): string {
  const decls = collectDeclarations(PROTOCOL);
  const gen = new Generator(decls);
  const publicFns = ENTRY_TYPES.map((name) => {
    const decl = decls.get(name);
    if (!decl) throw new Error(`gen-guards: entry type ${name} not found in protocol.ts`);
    const fn = gen.namedGuard(name, decl);
    return `/** Validates an incoming {@link ${name}} message (08 §8.3). Never throws. */\nexport function is${name}(value: unknown): value is ${name} {\n  try {\n    return ${fn}(value, 0);\n  } catch {\n    return false;\n  }\n}`;
  });
  const prelude = PRELUDE.replace('__TYPES__', [...ENTRY_TYPES].sort().join(', '));
  return `${prelude}\n${gen.helperSource()}\n\n${publicFns.join('\n\n')}\n`;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isMain) {
  const source = generate();
  if (process.argv.includes('--check')) {
    const current = readFileSync(OUT, 'utf8');
    if (current !== source) {
      process.stderr.write('protocol.guards.ts is stale: run `npm run gen:guards`\n');
      process.exit(1);
    }
  } else {
    writeFileSync(OUT, source);
    process.stdout.write(`[novanode] wrote ${OUT}\n`);
  }
}
