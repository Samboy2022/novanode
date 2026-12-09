/**
 * Minimal lexical scope analysis over an acorn ESTree (09 §4.4).
 *
 * `ModuleTransformer` rewrites references to imported bindings (`x` → `__m0.default`). A name is
 * rewritten only when no enclosing function, block, catch or class scope declares it. This module
 * walks the tree once, tracks the declared names per scope, and calls back for every identifier
 * in reference position plus `import.meta`, `import()` and top-level `await`.
 */
import type { Node } from 'acorn';

/** Any ESTree node with its own fields (acorn's types are too narrow for generic walking). */
export type AnyNode = Node & Record<string, unknown>;

/** Callbacks from {@link walkReferences}. */
export interface ReferenceVisitor {
  /** Names the caller cares about (only these are tracked for shadowing). */
  readonly tracked: ReadonlySet<string>;
  /** Identifier in reference position not shadowed by an inner scope. `shorthand` = `{ x }` property. */
  onReference(node: AnyNode, shorthand: boolean): void;
  /** `import.meta`. */
  onImportMeta(node: AnyNode): void;
  /** `import(x)`. */
  onDynamicImport(node: AnyNode): void;
  /** `await` / `for await` outside any function. */
  onTopLevelAwait(): void;
}

const SKIP_KEYS = new Set(['type', 'start', 'end', 'loc', 'range', 'raw', 'value', 'regex', 'bigint', 'sourceType']);

function isNode(v: unknown): v is AnyNode {
  return v !== null && typeof v === 'object' && typeof (v as { type?: unknown }).type === 'string';
}

/** Adds every binding name of a declaration pattern to `out`. */
export function patternNames(pattern: AnyNode | null | undefined, out: string[] = []): string[] {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern.name as string);
      break;
    case 'ObjectPattern':
      for (const p of pattern.properties as AnyNode[]) {
        patternNames(p.type === 'RestElement' ? (p.argument as AnyNode) : (p.value as AnyNode), out);
      }
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements as Array<AnyNode | null>) patternNames(el, out);
      break;
    case 'AssignmentPattern':
      patternNames(pattern.left as AnyNode, out);
      break;
    case 'RestElement':
      patternNames(pattern.argument as AnyNode, out);
      break;
    default:
      break;
  }
  return out;
}

/** Collects `var` names declared anywhere inside a function body (not crossing nested functions). */
function collectVarNames(node: AnyNode | null | undefined, out: string[]): void {
  if (!node) return;
  switch (node.type) {
    case 'VariableDeclaration':
      if (node.kind === 'var') for (const d of node.declarations as AnyNode[]) patternNames(d.id as AnyNode, out);
      return;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
    case 'ClassDeclaration':
    case 'ClassExpression':
      return;
    default:
      break;
  }
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) if (isNode(c) && isStatementLike(c)) collectVarNames(c, out);
    } else if (isNode(v) && isStatementLike(v)) {
      collectVarNames(v, out);
    }
  }
}

function isStatementLike(n: AnyNode): boolean {
  return n.type.endsWith('Statement') || n.type === 'VariableDeclaration' || n.type === 'SwitchCase' || n.type === 'CatchClause';
}

/** Lexical names declared directly in a block body (`let`/`const`/`class`/`function`). */
function blockNames(body: readonly AnyNode[], out: string[]): void {
  for (const s of body) {
    const decl = s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration' ? (s.declaration as AnyNode | null) : s;
    if (!decl) continue;
    if (decl.type === 'VariableDeclaration' && decl.kind !== 'var') {
      for (const d of decl.declarations as AnyNode[]) patternNames(d.id as AnyNode, out);
    } else if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) {
      out.push((decl.id as AnyNode).name as string);
    }
  }
}

class Walker {
  private readonly scopes: Array<Set<string>> = [];
  private functionDepth = 0;

  constructor(private readonly v: ReferenceVisitor) {}

  private shadowed(name: string): boolean {
    for (let i = this.scopes.length - 1; i >= 0; i--) if (this.scopes[i]!.has(name)) return true;
    return false;
  }

  private push(names: readonly string[]): void {
    const set = new Set<string>();
    for (const n of names) if (this.v.tracked.has(n)) set.add(n);
    this.scopes.push(set);
  }

  private pop(): void {
    this.scopes.pop();
  }

  private ref(node: AnyNode, shorthand = false): void {
    const name = node.name as string;
    if (this.v.tracked.has(name) && !this.shadowed(name)) this.v.onReference(node, shorthand);
  }

  visit(node: AnyNode | null | undefined): void {
    if (!node) return;
    switch (node.type) {
      case 'Identifier':
        this.ref(node);
        return;
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'PrivateIdentifier':
      case 'Literal':
        return;
      case 'ExportNamedDeclaration':
        this.visit(node.declaration as AnyNode | null);
        return;
      case 'MetaProperty':
        if ((node.meta as AnyNode).name === 'import') this.v.onImportMeta(node);
        return;
      case 'ImportExpression':
        this.v.onDynamicImport(node);
        this.visit(node.source as AnyNode);
        this.visit(node.options as AnyNode | null);
        return;
      case 'AwaitExpression':
        if (this.functionDepth === 0) this.v.onTopLevelAwait();
        this.visit(node.argument as AnyNode);
        return;
      case 'ForOfStatement':
        if (node.await && this.functionDepth === 0) this.v.onTopLevelAwait();
        this.loop(node);
        return;
      case 'ForStatement':
      case 'ForInStatement':
        this.loop(node);
        return;
      case 'MemberExpression':
        this.visit(node.object as AnyNode);
        if (node.computed) this.visit(node.property as AnyNode);
        return;
      case 'Property':
        this.property(node);
        return;
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (node.computed) this.visit(node.key as AnyNode);
        this.visit(node.value as AnyNode | null);
        return;
      case 'LabeledStatement':
        this.visit(node.body as AnyNode);
        return;
      case 'BreakStatement':
      case 'ContinueStatement':
        return;
      case 'VariableDeclarator':
        this.pattern(node.id as AnyNode);
        this.visit(node.init as AnyNode | null);
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        this.fn(node);
        return;
      case 'ClassDeclaration':
      case 'ClassExpression':
        this.cls(node);
        return;
      case 'BlockStatement':
      case 'StaticBlock':
      case 'Program': {
        const names: string[] = [];
        blockNames(node.body as AnyNode[], names);
        if (node.type !== 'Program') this.push(names);
        for (const s of node.body as AnyNode[]) this.visit(s);
        if (node.type !== 'Program') this.pop();
        return;
      }
      case 'SwitchStatement': {
        this.visit(node.discriminant as AnyNode);
        const names: string[] = [];
        for (const c of node.cases as AnyNode[]) blockNames(c.consequent as AnyNode[], names);
        this.push(names);
        for (const c of node.cases as AnyNode[]) {
          this.visit(c.test as AnyNode | null);
          for (const s of c.consequent as AnyNode[]) this.visit(s);
        }
        this.pop();
        return;
      }
      case 'CatchClause':
        this.push(patternNames(node.param as AnyNode | null));
        this.pattern(node.param as AnyNode | null);
        this.visit(node.body as AnyNode);
        this.pop();
        return;
      case 'AssignmentExpression':
        this.pattern(node.left as AnyNode, false);
        this.visit(node.right as AnyNode);
        return;
      default:
        this.children(node);
    }
  }

  private children(node: AnyNode): void {
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const v = node[key];
      if (Array.isArray(v)) {
        for (const c of v) if (isNode(c)) this.visit(c);
      } else if (isNode(v)) {
        this.visit(v);
      }
    }
  }

  private property(node: AnyNode): void {
    if (node.computed) this.visit(node.key as AnyNode);
    const value = node.value as AnyNode;
    if (node.shorthand && value.type === 'Identifier') {
      this.ref(value, true);
      return;
    }
    this.visit(value);
  }

  /**
   * Visits a pattern. In declarations (`binding`), identifiers are bindings, not references;
   * defaults and computed keys are still expressions. In assignments they are references.
   */
  private pattern(node: AnyNode | null | undefined, binding = true): void {
    if (!node) return;
    switch (node.type) {
      case 'Identifier':
        if (!binding) this.ref(node);
        return;
      case 'ObjectPattern':
        for (const p of node.properties as AnyNode[]) {
          if (p.type === 'RestElement') this.pattern(p.argument as AnyNode, binding);
          else {
            if (p.computed) this.visit(p.key as AnyNode);
            this.pattern(p.value as AnyNode, binding);
          }
        }
        return;
      case 'ArrayPattern':
        for (const el of node.elements as Array<AnyNode | null>) this.pattern(el, binding);
        return;
      case 'AssignmentPattern':
        this.pattern(node.left as AnyNode, binding);
        this.visit(node.right as AnyNode);
        return;
      case 'RestElement':
        this.pattern(node.argument as AnyNode, binding);
        return;
      default:
        this.visit(node); // member expression targets etc.
    }
  }

  private loop(node: AnyNode): void {
    const init = (node.init ?? node.left) as AnyNode | null;
    const names: string[] = [];
    if (init?.type === 'VariableDeclaration' && init.kind !== 'var') {
      for (const d of init.declarations as AnyNode[]) patternNames(d.id as AnyNode, names);
    }
    this.push(names);
    if (init?.type === 'VariableDeclaration') this.visit(init);
    else if (node.left) this.pattern(init, false);
    else this.visit(init);
    this.visit(node.test as AnyNode | null);
    this.visit(node.update as AnyNode | null);
    this.visit(node.right as AnyNode | null);
    this.visit(node.body as AnyNode);
    this.pop();
  }

  private fn(node: AnyNode): void {
    const names: string[] = [];
    if (node.type === 'FunctionExpression' && node.id) names.push((node.id as AnyNode).name as string);
    for (const p of node.params as AnyNode[]) patternNames(p, names);
    if (node.type !== 'ArrowFunctionExpression') names.push('arguments');
    const body = node.body as AnyNode;
    if (body.type === 'BlockStatement') collectVarNames(body, names);
    this.push(names);
    this.functionDepth++;
    for (const p of node.params as AnyNode[]) this.pattern(p);
    this.visit(body);
    this.functionDepth--;
    this.pop();
  }

  private cls(node: AnyNode): void {
    this.visit(node.superClass as AnyNode | null);
    this.push(node.type === 'ClassExpression' && node.id ? [(node.id as AnyNode).name as string] : []);
    // Class fields and static blocks run as functions: `await` there is not top-level.
    this.functionDepth++;
    for (const m of (node.body as AnyNode).body as AnyNode[]) this.visit(m);
    this.functionDepth--;
    this.pop();
  }
}

/** Walks `program` calling `visitor` for unshadowed references, `import.meta`, `import()` and TLA. */
export function walkReferences(program: AnyNode, visitor: ReferenceVisitor): void {
  new Walker(visitor).visit(program);
}
