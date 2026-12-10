/**
 * Expression-level half of `TypeScriptStripper` (09 §4.2): tokens, helpers, parameters, functions,
 * classes and object literals. Statement-level TS constructs live in `strip-typescript.ts`.
 */
import { TextEdits } from './text-edits';
import { TsStripError, tokenizeTs, type Token } from './ts-tokenizer';
import { TypeSkipper, matchBracket, skipAngles } from './ts-types';

/** Options for `stripTypeScript`. */
export interface StripOptions {
  /** `.tsx` / `.jsx`-in-TS: JSX elements are recognised by the tokenizer. */
  jsx?: boolean;
}

/** Keywords after which a token cannot continue an expression (`x!`, `x as T`, `f<T>()`). */
export const NOT_EXPR_END = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
  'if', 'while', 'for', 'switch', 'catch', 'with', 'export', 'import', 'default', 'extends', 'implements', 'const', 'let',
  'var', 'function', 'class', 'enum', 'interface',
]);
const TS_MODIFIERS = new Set(['public', 'private', 'protected', 'readonly', 'declare', 'abstract', 'override']);
const KEEP_MODIFIERS = new Set(['static', 'async', 'get', 'set', 'accessor', '*']);
const STMT_KEYWORDS_BREAKING_ASI = new Set(['in', 'of', 'instanceof', 'as', 'satisfies']);
const BLOCK_PREV_NAMES = new Set(['else', 'try', 'finally', 'do']);

/** Shared state and expression-level handling for the stripper. */
export abstract class StripperBase {
  protected readonly toks: Token[];
  protected readonly edits: TextEdits;
  protected readonly types: TypeSkipper;
  protected readonly blanked: Uint8Array;
  protected lastBraceWasBlock = false;

  constructor(
    protected readonly src: string,
    opts: StripOptions,
  ) {
    this.toks = tokenizeTs(src, opts.jsx === true);
    this.edits = new TextEdits(src);
    this.types = new TypeSkipper(this.toks);
    this.blanked = new Uint8Array(this.toks.length);
  }

  // ── helpers ──────────────────────────────────────────────────────────────────────────────
  protected v(i: number): string | undefined {
    return this.toks[i]?.value;
  }

  protected isName(i: number): boolean {
    return this.toks[i]?.kind === 'name';
  }

  protected fail(msg: string, i: number): never {
    throw new TsStripError(msg, this.toks[i]?.start ?? this.src.length);
  }

  /** Blanks tokens `[i, j)` (and the trivia between them). */
  protected blank(i: number, j: number): void {
    if (j <= i) return;
    this.edits.blank(this.toks[i]!.start, this.toks[j - 1]!.end);
    this.blanked.fill(1, i, j);
  }

  protected prevIsExprEnd(i: number): boolean {
    const p = this.toks[i - 1];
    if (!p) return false;
    switch (p.kind) {
      case 'name':
        return !NOT_EXPR_END.has(p.value);
      case 'num':
      case 'string':
      case 'regex':
      case 'private':
        return true;
      case 'template':
        return p.value.endsWith('`');
      case 'jsx':
        return !p.value.endsWith('{');
      default:
        return p.value === ')' || p.value === ']' || p.value === '}';
    }
  }

  protected canEndStatement(i: number): boolean {
    const p = this.toks[i];
    if (!p) return false;
    if (p.kind === 'punct') return p.value === ')' || p.value === ']' || p.value === '}' || p.value === '++' || p.value === '--';
    return p.kind !== 'name' || !NOT_EXPR_END.has(p.value);
  }

  protected startsStatement(i: number): boolean {
    const t = this.toks[i]!;
    if (t.kind === 'name') return !STMT_KEYWORDS_BREAKING_ASI.has(t.value);
    return t.kind === 'string' || t.kind === 'num' || (t.kind === 'template' && t.value.startsWith('`'));
  }

  /** Processes expression tokens from `i` until a punct in `stops` (at this nesting level) or ASI. */
  protected exprUntil(i: number, end: number, stops: readonly string[], asi = false): number {
    let j = i;
    while (j < end) {
      const t = this.toks[j]!;
      if (t.kind === 'punct' && stops.includes(t.value)) return j;
      if (asi && j > i && t.nl && this.canEndStatement(j - 1) && this.startsStatement(j)) return j;
      if (t.kind === 'name' && (t.value === 'let' || t.value === 'const' || t.value === 'var') && this.v(j - 1) === '(') {
        j = this.varDecl(j, end, null);
        continue;
      }
      j = this.step(j, false);
    }
    return j;
  }

  /** `let/const/var` declarators: blanks `!` and `: T`; `ns` rewrites `x = …` to `x = ns.x = …`. */
  protected varDecl(i: number, end: number, ns: string | null): number {
    let j = i + 1;
    for (;;) {
      const bind = j;
      if (this.v(j) === '{' || this.v(j) === '[') j = matchBracket(this.toks, j);
      else if (this.isName(j)) j++;
      else return j;
      if (this.v(j) === '!' && this.v(j + 1) === ':') {
        this.blank(j, j + 1);
        j++;
      }
      if (this.v(j) === ':') {
        const k = this.types.type(j + 1);
        this.blank(j, k);
        j = k;
      }
      if (this.v(j) === '=') {
        if (ns && this.isName(bind)) this.edits.insert(this.toks[j]!.end, ` ${ns}.${this.v(bind)!} =`);
        j = this.exprUntil(j + 1, end, [',', ';', ')', ']', '}'], true);
      }
      if (this.v(j) !== ',') return j;
      j++;
    }
  }

  // ── expressions ──────────────────────────────────────────────────────────────────────────
  /** Processes one token (or one bracketed group / declaration) and returns the next index. */
  protected step(i: number, stmtStart: boolean): number {
    const t = this.toks[i]!;
    const v = t.value;
    if (t.kind === 'punct') {
      switch (v) {
        case '(':
          return this.paren(i);
        case '[': {
          const close = matchBracket(this.toks, i);
          this.exprUntil(i + 1, close - 1, []);
          return close;
        }
        case '{':
          return this.brace(i, stmtStart);
        case '<':
          return this.angle(i);
        case '!':
          if (this.prevIsExprEnd(i) && !t.nl) this.blank(i, i + 1);
          return i + 1;
        case '@':
          this.fail('Decorators need the esbuild fallback', i);
          break;
        default:
          return i + 1;
      }
    }
    if (t.kind === 'name') {
      if (v === 'function') return this.fn(i);
      if (v === 'class') return this.cls(i);
      if ((v === 'as' || v === 'satisfies') && this.prevIsExprEnd(i) && !t.nl) {
        const k = this.types.type(i + 1);
        this.blank(i, k);
        return k;
      }
      if (v === 'abstract' && this.v(i + 1) === 'class') {
        this.blank(i, i + 1);
        return i + 1;
      }
    }
    return i + 1;
  }

  protected angle(i: number): number {
    if (this.prevIsExprEnd(i)) {
      const k = skipAngles(this.toks, i);
      if (k > 0 && (this.v(k) === '(' || (this.toks[k]?.kind === 'template' && this.toks[k]!.value.startsWith('`')))) {
        this.blank(i, k);
        return k;
      }
      return i + 1;
    }
    const k = skipAngles(this.toks, i, true);
    if (k > 0 && this.v(k) === '(' && this.arrowAfterParen(k, true)) {
      this.blank(i, k);
      return this.paren(k);
    }
    if (k > 0) this.fail('Angle-bracket type assertions need the esbuild fallback', i);
    return i + 1;
  }

  /** Index of `=>` if the paren at `open` is an arrow parameter list (with optional return type), else -1. */
  protected arrowAfterParen(open: number, allowReturnType: boolean): number {
    const close = matchBracket(this.toks, open);
    if (this.v(close) === '=>' && !this.toks[close]!.nl) return close;
    if (allowReturnType && this.v(close) === ':') {
      try {
        const k = this.types.type(close + 1);
        if (this.v(k) === '=>') return k;
      } catch {
        return -1;
      }
    }
    return -1;
  }

  protected paren(i: number): number {
    const close = matchBracket(this.toks, i);
    const prev = this.v(i - 1);
    const callLike = this.prevIsExprEnd(i) && prev !== 'async';
    // A catch **clause** has a parameter list (`try {} catch (e) {}`). A `.catch(handler)` call does
    // not: its parens hold arguments, and treating them as parameters makes the stripper choke on the
    // arrow function that is usually there (`p.catch((e: Error) => …)`). The `.` is what tells them
    // apart, since a clause can never be preceded by member access.
    const isCatchClause = prev === 'catch' && this.v(i - 2) !== '.';
    const arrow = this.arrowAfterParen(i, !callLike && prev !== '?');
    if (arrow >= 0 || isCatchClause) {
      this.params(i, close);
      if (arrow > close) this.blank(close, arrow);
      return arrow >= 0 ? arrow : close;
    }
    this.exprUntil(i + 1, close - 1, []);
    return close;
  }

  protected brace(i: number, stmtStart: boolean): number {
    const close = matchBracket(this.toks, i);
    const p = this.toks[i - 1];
    const isBlock =
      stmtStart ||
      !p ||
      (p.kind === 'punct' && (p.value === ')' || p.value === '=>' || p.value === ';' || p.value === '{' || p.value === '}')) ||
      (p.kind === 'name' && BLOCK_PREV_NAMES.has(p.value));
    if (isBlock) this.block(i + 1, close - 1);
    else this.object(i + 1, close - 1);
    this.lastBraceWasBlock = isBlock;
    return close;
  }

  protected object(i: number, end: number): void {
    while (i < end) {
      if (this.v(i) === ',') {
        i++;
        continue;
      }
      if (this.v(i) === '...') {
        i = this.exprUntil(i + 1, end, [',']);
        continue;
      }
      while (['get', 'set', 'async', '*'].includes(this.v(i)!) && ![',', '(', ':', '=', '<'].includes(this.v(i + 1) ?? ',') && i + 1 < end) i++;
      if (this.v(i) === '[') {
        const k = matchBracket(this.toks, i);
        this.exprUntil(i + 1, k - 1, []);
        i = k;
      } else i++;
      if (this.v(i) === '<' || this.v(i) === '(') i = this.method(i, false);
      else if (this.v(i) === ':' || this.v(i) === '=') i = this.exprUntil(i + 1, end, [',']);
    }
  }

  /** Function / method tail from `<` or `(`: type params, params, return type, body or overload. */
  protected method(i: number, ctor: boolean, hasExtends = false, memberStart = i): number {
    let j = i;
    if (this.v(j) === '<') {
      const k = skipAngles(this.toks, j, true);
      if (k < 0) this.fail('Bad type parameters', j);
      this.blank(j, k);
      j = k;
    }
    if (this.v(j) !== '(') this.fail('Expected (', j);
    const pClose = matchBracket(this.toks, j);
    const props = this.params(j, pClose);
    j = pClose;
    if (this.v(j) === ':') {
      const k = this.types.type(j + 1);
      this.blank(j, k);
      j = k;
    }
    if (this.v(j) === '{') {
      const bodyClose = matchBracket(this.toks, j);
      if (ctor && props.length > 0) this.insertParamProps(j, bodyClose, props, hasExtends);
      this.block(j + 1, bodyClose - 1);
      this.lastBraceWasBlock = true;
      return bodyClose;
    }
    const k = this.v(j) === ';' ? j + 1 : j; // overload signature / abstract method
    this.blank(memberStart, k);
    return k;
  }

  protected insertParamProps(open: number, close: number, props: readonly string[], hasExtends: boolean): void {
    const assigns = props.map((p) => `this.${p} = ${p};`).join('');
    let at = this.toks[open]!.end;
    if (hasExtends) {
      let depth = 0;
      for (let k = open + 1; k < close - 1; k++) {
        const vv = this.v(k);
        if (vv === '{' || vv === '(' || vv === '[') depth++;
        else if (vv === '}' || vv === ')' || vv === ']') depth--;
        else if (depth === 0 && vv === 'super' && this.v(k + 1) === '(') {
          let e = matchBracket(this.toks, k + 1);
          if (this.v(e) === ';') e++;
          at = this.toks[e - 1]!.end;
          this.edits.insert(at, (this.v(e - 1) === ';' ? '' : ';') + assigns);
          return;
        }
      }
    }
    this.edits.insert(at, assigns);
  }

  /** Parameter list `(…)`: blanks modifiers, `?`, `: T` and `this` params. Returns property names. */
  protected params(open: number, closeAfter: number): string[] {
    const close = closeAfter - 1;
    const props: string[] = [];
    let j = open + 1;
    while (j < close) {
      const start = j;
      let isProp = false;
      while (TS_MODIFIERS.has(this.v(j)!) && (this.isName(j + 1) || this.v(j + 1) === '{' || this.v(j + 1) === '[')) {
        this.blank(j, j + 1);
        isProp = true;
        j++;
      }
      if (this.v(j) === '...') j++;
      if (this.v(j) === 'this' && (this.v(j + 1) === ':' || this.v(j + 1) === ',' || j + 1 === close)) {
        let k = this.v(j + 1) === ':' ? this.types.type(j + 2) : j + 1;
        if (this.v(k) === ',') k++;
        this.blank(start, k);
        j = k;
        continue;
      }
      if (this.v(j) === '{' || this.v(j) === '[') {
        const k = matchBracket(this.toks, j);
        if (this.v(j) === '{') this.object(j + 1, k - 1);
        j = k;
      } else if (this.isName(j)) {
        if (isProp) props.push(this.v(j)!);
        j++;
      } else this.fail('Unexpected token in parameters', j);
      if (this.v(j) === '?') {
        this.blank(j, j + 1);
        j++;
      }
      if (this.v(j) === ':') {
        const k = this.types.type(j + 1);
        this.blank(j, k);
        j = k;
      }
      if (this.v(j) === '=') j = this.exprUntil(j + 1, close, [',']);
      if (this.v(j) === ',') j++;
      else if (j !== close) this.fail('Unexpected token in parameters', j);
    }
    return props;
  }

  protected fn(i: number): number {
    let j = i + 1;
    if (this.v(j) === '*') j++;
    if (this.isName(j)) j++;
    let start = i;
    while (['async', 'export', 'default', 'declare'].includes(this.v(start - 1) ?? '') && !this.toks[start]!.nl) start--;
    this.lastBraceWasBlock = true;
    return this.method(j, false, false, start);
  }

  protected cls(i: number): number {
    let j = i + 1;
    if (this.isName(j) && this.v(j) !== 'extends' && this.v(j) !== 'implements') j++;
    if (this.v(j) === '<') {
      const k = skipAngles(this.toks, j, true);
      if (k < 0) this.fail('Bad class type parameters', j);
      this.blank(j, k);
      j = k;
    }
    let hasExtends = false;
    if (this.v(j) === 'extends') {
      hasExtends = true;
      j++;
      while (j < this.toks.length && this.v(j) !== '{' && this.v(j) !== 'implements') {
        if (this.v(j) === '<' && this.prevIsExprEnd(j)) {
          const k = skipAngles(this.toks, j);
          if (k > 0) {
            this.blank(j, k);
            j = k;
            continue;
          }
        }
        j = this.step(j, false);
      }
    }
    if (this.v(j) === 'implements') {
      let k = j + 1;
      for (;;) {
        k = this.types.type(k, true);
        if (this.v(k) !== ',') break;
        k++;
      }
      this.blank(j, k);
      j = k;
    }
    if (this.v(j) !== '{') this.fail('Expected class body', j);
    const close = matchBracket(this.toks, j);
    this.classBody(j + 1, close - 1, hasExtends);
    this.lastBraceWasBlock = true;
    return close;
  }

  protected classBody(i: number, end: number, hasExtends: boolean): void {
    const keyish = (k: number) => {
      const t = this.toks[k];
      if (!t) return false;
      return t.kind === 'name' || t.kind === 'string' || t.kind === 'num' || t.kind === 'private' || t.value === '[' || t.value === '*' || t.value === '{';
    };
    while (i < end) {
      if (this.v(i) === ';') {
        i++;
        continue;
      }
      if (this.v(i) === '@') this.fail('Decorators need the esbuild fallback', i);
      const memberStart = i;
      let declareOrAbstract = false;
      let isStatic = false;
      while ((TS_MODIFIERS.has(this.v(i)!) || KEEP_MODIFIERS.has(this.v(i)!)) && keyish(i + 1) && !(this.v(i + 1) === '{' && this.v(i) !== 'static')) {
        if (TS_MODIFIERS.has(this.v(i)!)) {
          if (this.v(i) === 'declare' || this.v(i) === 'abstract') declareOrAbstract = true;
          this.blank(i, i + 1);
        }
        if (this.v(i) === 'static') isStatic = true;
        i++;
      }
      if (isStatic && this.v(i) === '{') {
        const k = matchBracket(this.toks, i);
        this.block(i + 1, k - 1);
        i = k;
        continue;
      }
      if (this.v(i) === '[' && this.isName(i + 1) && this.v(i + 2) === ':') {
        let k = matchBracket(this.toks, i);
        if (this.v(k) === '?') k++;
        if (this.v(k) === ':') k = this.types.type(k + 1);
        if (this.v(k) === ';') k++;
        this.blank(memberStart, k);
        i = k;
        continue;
      }
      const keyTok = i;
      if (this.v(i) === '[') {
        const k = matchBracket(this.toks, i);
        this.exprUntil(i + 1, k - 1, []);
        i = k;
      } else i++;
      if (this.v(i) === '?' || this.v(i) === '!') {
        this.blank(i, i + 1);
        i++;
      }
      if (this.v(i) === '<' || this.v(i) === '(') {
        i = this.method(i, this.v(keyTok) === 'constructor', hasExtends, memberStart);
        continue;
      }
      if (this.v(i) === ':') {
        const k = this.types.type(i + 1);
        this.blank(i, k);
        i = k;
      }
      if (this.v(i) === '=') i = this.exprUntil(i + 1, end, [';', '}'], true);
      if (this.v(i) === ';') i++;
      if (declareOrAbstract) this.blank(memberStart, i);
    }
  }

  /** Statement list `[i, end)`; `ns` is the enclosing namespace name, if any. */
  protected abstract block(i: number, end: number, ns?: string | null): void;
}
