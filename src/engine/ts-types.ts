/**
 * Type-syntax skipping for `TypeScriptStripper` (09 §4.2): finds where a type annotation,
 * type argument list or type parameter list ends, so the stripper can blank it.
 */
import { TsStripError, type Token } from './ts-tokenizer';

const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/** Index just after the bracket matching `toks[i]` (`(`, `[` or `{`). */
export function matchBracket(toks: readonly Token[], i: number): number {
  const open = toks[i]!.value;
  const close = OPEN[open];
  if (!close) throw new TsStripError(`Expected bracket, got ${open}`, toks[i]!.start);
  let depth = 0;
  for (let j = i; j < toks.length; j++) {
    const t = toks[j]!;
    if (t.kind !== 'punct') continue;
    if (t.value === '(' || t.value === '[' || t.value === '{') depth++;
    else if (t.value === ')' || t.value === ']' || t.value === '}') {
      depth--;
      if (depth === 0) {
        if (t.value !== close) throw new TsStripError(`Mismatched ${open}`, t.start);
        return j + 1;
      }
    }
  }
  throw new TsStripError(`Unclosed ${open}`, toks[i]!.start);
}

const TYPE_PUNCT = new Set([',', '.', '|', '&', '?', ':', '[', ']', '(', ')', '{', '}', '=>', ';', '-', '...', '?.', '=']);
const NON_TYPE_NAMES = new Set(['return', 'function', 'class', 'var', 'let', 'const', 'if', 'for', 'while', 'switch', 'throw', 'delete', 'yield', 'await']);

/**
 * Index just after a `<…>` type argument/parameter list starting at `toks[i]` (`<`), or `-1`
 * when the tokens cannot be type arguments (then `<` is a comparison).
 */
export function skipAngles(toks: readonly Token[], i: number, allowDefaults = false): number {
  if (toks[i]?.value !== '<') return -1;
  let depth = 0;
  for (let j = i; j < toks.length; j++) {
    const t = toks[j]!;
    if (t.kind === 'punct') {
      if (t.value === '<') depth++;
      else if (t.value === '>') {
        depth--;
        if (depth === 0) return j + 1;
      } else if (t.value === '(' || t.value === '[' || t.value === '{') {
        j = matchBracketSafe(toks, j) - 1;
        if (j < 0) return -1;
      } else if (t.value === '=' && !allowDefaults) return -1;
      else if (!TYPE_PUNCT.has(t.value)) return -1;
    } else if (t.kind === 'name') {
      if (NON_TYPE_NAMES.has(t.value) && toks[j - 1]?.value !== '.') return -1;
    } else if (t.kind === 'regex' || t.kind === 'jsx') return -1;
  }
  return -1;
}

function matchBracketSafe(toks: readonly Token[], i: number): number {
  try {
    return matchBracket(toks, i);
  } catch {
    return 0;
  }
}

/** Type skipper over a token array. */
export class TypeSkipper {
  constructor(private readonly toks: readonly Token[]) {}

  private v(i: number): string | undefined {
    return this.toks[i]?.value;
  }

  /** Index after a full type starting at `i` (conditional and function types included). */
  type(i: number, noConditional = false): number {
    const v = this.v(i);
    // Function / constructor types: `(a: T) => R`, `<T>(a: T) => R`, `new (…) => R`, `abstract new …`.
    if (v === 'abstract' && this.v(i + 1) === 'new') return this.type(i + 1, noConditional);
    if (v === 'new' && (this.v(i + 1) === '(' || this.v(i + 1) === '<')) return this.fnType(i + 1);
    if (v === '<') return this.fnType(i);
    if (v === '(' && this.isFnTypeParen(i)) return this.fnType(i);
    if (v === 'asserts' && this.toks[i + 1]?.kind === 'name' && !this.toks[i + 1]!.nl) {
      let j = i + 2;
      if (this.v(j) === 'is') j = this.type(j + 1);
      return j;
    }
    if (this.toks[i]?.kind === 'name' && this.v(i + 1) === 'is' && !this.toks[i + 1]!.nl) return this.type(i + 2);
    let j = this.union(i);
    if (!noConditional && this.v(j) === 'extends' && !this.toks[j]!.nl) {
      j = this.union(j + 1, true);
      if (this.v(j) !== '?') throw new TsStripError('Expected ? in conditional type', this.toks[j]?.start ?? 0);
      j = this.type(j + 1);
      if (this.v(j) !== ':') throw new TsStripError('Expected : in conditional type', this.toks[j]?.start ?? 0);
      j = this.type(j + 1);
    }
    return j;
  }

  private isFnTypeParen(i: number): boolean {
    const close = matchBracketSafe(this.toks, i);
    return close > 0 && this.v(close) === '=>';
  }

  private fnType(i: number): number {
    let j = i;
    if (this.v(j) === '<') {
      j = skipAngles(this.toks, j, true);
      if (j < 0) throw new TsStripError('Bad type parameters', this.toks[i]!.start);
    }
    if (this.v(j) !== '(') throw new TsStripError('Expected ( in function type', this.toks[j]?.start ?? 0);
    j = matchBracket(this.toks, j);
    if (this.v(j) !== '=>') throw new TsStripError('Expected => in function type', this.toks[j]?.start ?? 0);
    return this.type(j + 1);
  }

  private union(i: number, noConditional = false): number {
    let j = i;
    if (this.v(j) === '|' || this.v(j) === '&') j++;
    j = this.operand(j, noConditional);
    while (this.v(j) === '|' || this.v(j) === '&') j = this.operand(j + 1, noConditional);
    return j;
  }

  private operand(i: number, noConditional: boolean): number {
    let j = i;
    const v = this.v(j);
    if (v === 'keyof' || v === 'unique' || v === 'readonly') return this.operand(j + 1, noConditional);
    if (v === 'infer') {
      j += 2;
      if (this.v(j) === 'extends' && noConditional === false) {
        // `infer U extends X` constraint (only where it cannot start a conditional type)
        j = this.operand(j + 1, true);
      }
      return this.postfix(j);
    }
    if (v === 'typeof') {
      j = this.entityName(j + 1);
      if (this.v(j) === '<') j = this.typeArgs(j);
      return this.postfix(j);
    }
    if (v === '(' && !this.isFnTypeParen(j)) return this.postfix(this.parenthesized(j));
    if (v === '(' || v === '<' || v === 'new') return this.type(j);
    return this.postfix(this.primary(j));
  }

  private parenthesized(i: number): number {
    const j = this.type(i + 1);
    if (this.v(j) !== ')') throw new TsStripError('Expected ) in type', this.toks[j]?.start ?? 0);
    return j + 1;
  }

  private primary(i: number): number {
    const t = this.toks[i];
    if (!t) throw new TsStripError('Expected type', 0);
    if (t.value === '{' || t.value === '[') return matchBracket(this.toks, i);
    if (t.kind === 'string' || t.kind === 'num') return i + 1;
    if (t.kind === 'template') {
      let j = i;
      while (this.toks[j]?.kind === 'template' && this.toks[j]!.value.endsWith('${')) j = this.type(j + 1);
      return j + 1;
    }
    if (t.value === '-' && this.toks[i + 1]?.kind === 'num') return i + 2;
    if (t.value === 'import' && this.v(i + 1) === '(') {
      let j = matchBracket(this.toks, i + 1);
      if (this.v(j) === '.') j = this.entityName(j + 1);
      if (this.v(j) === '<') j = this.typeArgs(j);
      return j;
    }
    if (t.kind === 'name') {
      let j = this.entityName(i);
      if (this.v(j) === '<' && !this.toks[j]!.nl) j = this.typeArgs(j);
      return j;
    }
    throw new TsStripError(`Unexpected token in type: ${t.value}`, t.start);
  }

  private entityName(i: number): number {
    let j = i + 1;
    while (this.v(j) === '.' && this.toks[j + 1]?.kind === 'name') j += 2;
    return j;
  }

  private typeArgs(i: number): number {
    const j = skipAngles(this.toks, i, true);
    if (j < 0) throw new TsStripError('Bad type arguments', this.toks[i]!.start);
    return j;
  }

  private postfix(i: number): number {
    let j = i;
    while (this.v(j) === '[' && !this.toks[j]!.nl) j = matchBracket(this.toks, j);
    return j;
  }
}
