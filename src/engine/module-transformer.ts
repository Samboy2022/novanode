/**
 * `ModuleTransformer`: ESM syntax → runtime helper calls, keeping line numbers (09 §4.4, S5.3).
 *
 * The output is the body of a generator function (see `script-engine.ts`). Everything the link
 * phase needs is placed on line 1, before the first `yield`:
 *
 * ```
 * "use strict";var __m0=__import("m");__export("a",()=>a);__exportStar(__m1);yield;<original line 1>
 * ```
 *
 * The engine runs the generator once to register the export getters (so cyclic importers see
 * hoisted functions and TDZ bindings like Node), evaluates dependencies, then resumes the body.
 * Import declarations are blanked; references to imported names become member accesses on the
 * namespace (`x` → `__m0.default`), which keeps bindings live.
 */
import { Parser, type Options } from 'acorn';
import { walkReferences, patternNames, type AnyNode } from './scope-analysis';
import { TextEdits } from './text-edits';

/** Result of {@link transformEsm}. */
export interface EsmTransformResult {
  /** Generator body (no wrapper). */
  code: string;
  /** Static import / re-export specifiers in source order, without duplicates. */
  imports: string[];
  /** True when the module uses top-level `await` (body becomes an async generator). */
  hasTLA: boolean;
  /** Characters inserted before the original column 0 of line 1. */
  line1Offset: number;
}

/** Result of {@link transformCjs}. */
export interface CjsTransformResult {
  code: string;
}

const ACORN_MODULE: Options = { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true };
const ACORN_SCRIPT: Options = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  allowHashBang: true,
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: false,
  locations: true,
};

/** Parses `source` as an ES module (acorn, 09 §4.4). Throws acorn's `SyntaxError` with `loc`. */
export function parseModule(source: string): AnyNode {
  return Parser.parse(source, ACORN_MODULE) as unknown as AnyNode;
}

/** Parses `source` as a CommonJS script body. */
export function parseScript(source: string): AnyNode {
  return Parser.parse(source, ACORN_SCRIPT) as unknown as AnyNode;
}

/** Blanks a leading `#!` line (it is only legal at the very start of a file). */
export function stripHashbang(source: string): string {
  if (!source.startsWith('#!')) return source;
  const nl = source.indexOf('\n');
  const end = nl === -1 ? source.length : nl;
  return '//' + source.slice(2, end).replace(/[^\r]/g, ' ') + source.slice(end);
}

const str = (s: string): string => JSON.stringify(s);

function exportedName(node: AnyNode): string {
  return (node.type === 'Identifier' ? node.name : node.value) as string;
}

/**
 * Transforms an ES module (09 §4.4 table). `source` must already be plain JavaScript
 * (TypeScript and JSX steps run first).
 */
export function transformEsm(source: string, program: AnyNode = parseModule(source)): EsmTransformResult {
  const edits = new TextEdits(source);
  const imports: string[] = [];
  const moduleVar = new Map<string, string>();
  const varFor = (spec: string): string => {
    let v = moduleVar.get(spec);
    if (v === undefined) {
      v = `__m${moduleVar.size}`;
      moduleVar.set(spec, v);
      imports.push(spec);
    }
    return v;
  };

  /** Imported local name → replacement expression. */
  const bindings = new Map<string, string>();
  /** Exported name → getter body expression. */
  const exportGetters: Array<[string, string]> = [];
  const starExports: string[] = [];
  let defaultFnName: string | null = null;

  for (const stmt of program.body as AnyNode[]) {
    switch (stmt.type) {
      case 'ImportDeclaration': {
        const v = varFor((stmt.source as AnyNode).value as string);
        for (const spec of stmt.specifiers as AnyNode[]) {
          const local = (spec.local as AnyNode).name as string;
          if (spec.type === 'ImportNamespaceSpecifier') bindings.set(local, v);
          else if (spec.type === 'ImportDefaultSpecifier') bindings.set(local, `${v}.default`);
          else {
            const imported = exportedName(spec.imported as AnyNode);
            bindings.set(local, /^[A-Za-z_$][\w$]*$/.test(imported) ? `${v}.${imported}` : `${v}[${str(imported)}]`);
          }
        }
        edits.blank(stmt.start, stmt.end);
        break;
      }
      case 'ExportAllDeclaration': {
        const v = varFor((stmt.source as AnyNode).value as string);
        if (stmt.exported) exportGetters.push([exportedName(stmt.exported as AnyNode), v]);
        else starExports.push(v);
        edits.blank(stmt.start, stmt.end);
        break;
      }
      case 'ExportNamedDeclaration': {
        const decl = stmt.declaration as AnyNode | null;
        if (decl) {
          edits.blank(stmt.start, decl.start);
          const names =
            decl.type === 'VariableDeclaration'
              ? (decl.declarations as AnyNode[]).flatMap((d) => patternNames(d.id as AnyNode))
              : [((decl.id as AnyNode).name as string)];
          for (const n of names) exportGetters.push([n, n]);
          break;
        }
        const source = stmt.source as AnyNode | null;
        const v = source ? varFor(source.value as string) : null;
        for (const spec of stmt.specifiers as AnyNode[]) {
          const local = exportedName(spec.local as AnyNode);
          const exported = exportedName(spec.exported as AnyNode);
          exportGetters.push([exported, v ? `${v}[${str(local)}]` : local]);
        }
        edits.blank(stmt.start, stmt.end);
        break;
      }
      case 'ExportDefaultDeclaration': {
        const decl = stmt.declaration as AnyNode;
        const isFn = decl.type === 'FunctionDeclaration';
        const isClass = decl.type === 'ClassDeclaration';
        if ((isFn || isClass) && decl.id) {
          edits.blank(stmt.start, decl.start);
          exportGetters.push(['default', (decl.id as AnyNode).name as string]);
        } else if (isFn) {
          edits.blank(stmt.start, decl.start);
          edits.insert(source.indexOf('(', decl.start), ' __default');
          defaultFnName = '__default';
          exportGetters.push(['default', '__default']);
        } else {
          edits.replace(stmt.start, decl.start, 'const __default = ');
          exportGetters.push(['default', '__default']);
        }
        break;
      }
      default:
        break;
    }
  }

  let hasTLA = false;
  walkReferences(program, {
    tracked: new Set(bindings.keys()),
    onReference(node, shorthand) {
      const repl = bindings.get(node.name as string)!;
      edits.replace(node.start, node.end, shorthand ? `${node.name as string}: ${repl}` : repl);
    },
    onImportMeta(node) {
      edits.replace(node.start, node.end, '__importMeta');
    },
    onDynamicImport(node) {
      edits.replace(node.start, node.start + 'import'.length, '__dynamicImport');
    },
    onTopLevelAwait() {
      hasTLA = true;
    },
  });

  // Getters for re-exported imports read through the binding replacement (live).
  const getter = (expr: string): string => bindings.get(expr) ?? expr;
  let prefix = '"use strict";';
  if (moduleVar.size > 0) {
    prefix += 'var ' + [...moduleVar].map(([spec, v]) => `${v}=__import(${str(spec)})`).join(',') + ';';
  }
  if (defaultFnName) prefix += `Object.defineProperty(${defaultFnName},"name",{value:"default"});`;
  for (const [name, expr] of exportGetters) prefix += `__export(${str(name)},()=>${getter(expr)});`;
  for (const v of starExports) prefix += `__exportStar(${v});`;
  prefix += 'yield;';

  const body = edits.apply();
  return { code: prefix + body, imports, hasTLA, line1Offset: prefix.length };
}

/**
 * CommonJS transform: only `import()` → `__dynamicImport()` (09 §4.4). Skips parsing when the
 * source has no `import(`.
 */
export function transformCjs(source: string): CjsTransformResult {
  if (!/\bimport\s*\(/.test(source)) return { code: source };
  let program: AnyNode;
  try {
    program = parseScript(source);
  } catch {
    return { code: source }; // let evaluation report the syntax error with V8's message
  }
  const edits = new TextEdits(source);
  walkReferences(program, {
    tracked: new Set(),
    onReference() {},
    onImportMeta() {},
    onDynamicImport(node) {
      edits.replace(node.start, node.start + 'import'.length, '__dynamicImport');
    },
    onTopLevelAwait() {},
  });
  return { code: edits.apply() };
}

/**
 * Node 22.12 module detection (09 §4.1): a file classified as CommonJS that fails to parse as a
 * script but parses as a module (import/export, `import.meta`, top-level `await`) runs as ESM.
 */
export function looksLikeEsm(source: string): boolean {
  if (!/\b(import|export|await)\b/.test(source)) return false;
  try {
    parseScript(source);
    return false;
  } catch {
    try {
      parseModule(source);
      return true;
    } catch {
      return false;
    }
  }
}
