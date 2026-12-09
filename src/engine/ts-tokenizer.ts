/**
 * Tokenizer for `TypeScriptStripper` (09 §4.2). Produces a flat token list with source offsets;
 * comments and whitespace are skipped (their text is never touched by the stripper).
 *
 * - `>` is always a single-character token, so `Array<Set<T>>` closes two type argument lists
 *   (`>=`, `>>`, `>>>` become several tokens; the stripper never rewrites operators).
 * - Template literals yield `template` tokens for the literal parts and normal tokens inside `${…}`.
 * - In `.tsx`, JSX elements yield opaque `jsx` tokens for tags and text, and normal tokens inside
 *   `{…}` containers, so typed arrow functions inside JSX props are still stripped.
 */

/** Token kinds. */
export type TokKind = 'name' | 'punct' | 'string' | 'template' | 'regex' | 'num' | 'private' | 'jsx';

/** One token. `nl` is true when a line break precedes it (ASI). */
export interface Token {
  kind: TokKind;
  value: string;
  start: number;
  end: number;
  nl: boolean;
}

/** Thrown when the source cannot be tokenized (the caller falls back to esbuild or reports it). */
export class TsStripError extends Error {
  constructor(
    message: string,
    readonly pos: number,
  ) {
    super(message);
    this.name = 'TsStripError';
  }
}

const PUNCTS = [
  '...', '===', '!==', '**=', '<<=', '&&=', '||=', '??=',
  '=>', '==', '!=', '<=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<',
];

const EXPR_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'extends',
]);

const isIdStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 36 || c === 95 || c > 127;
const isIdPart = (c: number): boolean => isIdStart(c) || (c >= 48 && c <= 57);

class Tokenizer {
  readonly out: Token[] = [];
  private pos = 0;
  private nl = false;

  constructor(
    private readonly src: string,
    private readonly jsx: boolean,
  ) {}

  private push(kind: TokKind, start: number, end: number): void {
    this.out.push({ kind, value: this.src.slice(start, end), start, end, nl: this.nl });
    this.nl = false;
  }

  private regexAllowed(): boolean {
    const prev = this.out[this.out.length - 1];
    if (!prev) return true;
    if (prev.kind === 'name') return EXPR_KEYWORDS.has(prev.value);
    if (prev.kind === 'punct') return !(prev.value === ')' || prev.value === ']' || prev.value === '}' || prev.value === '++' || prev.value === '--');
    return false;
  }

  /** Skips whitespace and comments; records line breaks. */
  private skipTrivia(): void {
    const s = this.src;
    while (this.pos < s.length) {
      const c = s.charCodeAt(this.pos);
      if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) {
        this.nl = true;
        this.pos++;
      } else if (c === 32 || c === 9 || c === 11 || c === 12 || c === 0xa0 || c === 0xfeff) {
        this.pos++;
      } else if (c === 47 && s.charCodeAt(this.pos + 1) === 47) {
        while (this.pos < s.length && s.charCodeAt(this.pos) !== 10) this.pos++;
      } else if (c === 47 && s.charCodeAt(this.pos + 1) === 42) {
        const end = s.indexOf('*/', this.pos + 2);
        if (end === -1) throw new TsStripError('Unterminated comment', this.pos);
        if (/[\n\r\u2028\u2029]/.test(s.slice(this.pos, end))) this.nl = true;
        this.pos = end + 2;
      } else if (c === 35 && this.pos === 0 && s.charCodeAt(1) === 33) {
        while (this.pos < s.length && s.charCodeAt(this.pos) !== 10) this.pos++;
      } else {
        return;
      }
    }
  }

  private readString(quote: number): void {
    const s = this.src;
    const start = this.pos++;
    while (this.pos < s.length) {
      const c = s.charCodeAt(this.pos);
      if (c === 92) this.pos += 2;
      else if (c === quote) {
        this.pos++;
        this.push('string', start, this.pos);
        return;
      } else if (c === 10) break;
      else this.pos++;
    }
    throw new TsStripError('Unterminated string constant', start);
  }

  /** Reads template characters from `pos` (just after `` ` `` or `}`) up to `${` or the closing backtick. */
  private readTemplatePart(start: number): boolean {
    const s = this.src;
    while (this.pos < s.length) {
      const c = s.charCodeAt(this.pos);
      if (c === 92) this.pos += 2;
      else if (c === 96) {
        this.pos++;
        this.push('template', start, this.pos);
        return false;
      } else if (c === 36 && s.charCodeAt(this.pos + 1) === 123) {
        this.pos += 2;
        this.push('template', start, this.pos);
        return true;
      } else this.pos++;
    }
    throw new TsStripError('Unterminated template', start);
  }

  private readRegex(): void {
    const s = this.src;
    const start = this.pos++;
    let inClass = false;
    while (this.pos < s.length) {
      const c = s.charCodeAt(this.pos);
      if (c === 92) this.pos += 2;
      else if (c === 10) break;
      else if (c === 91) {
        inClass = true;
        this.pos++;
      } else if (c === 93) {
        inClass = false;
        this.pos++;
      }
      else if (c === 47 && !inClass) {
        this.pos++;
        while (this.pos < s.length && isIdPart(s.charCodeAt(this.pos))) this.pos++;
        this.push('regex', start, this.pos);
        return;
      } else this.pos++;
    }
    throw new TsStripError('Unterminated regular expression', start);
  }

  private readNumber(): void {
    const s = this.src;
    const start = this.pos;
    while (this.pos < s.length) {
      const c = s.charCodeAt(this.pos);
      if (isIdPart(c) || c === 46) this.pos++;
      else if ((c === 43 || c === 45) && /[eE]/.test(s[this.pos - 1]!) && !/^0[xX]/.test(s.slice(start, this.pos))) this.pos++;
      else break;
    }
    this.push('num', start, this.pos);
  }

  /** Tokenizes until a `}` closes the current `{`/`${` level (or EOF when `topLevel`). */
  run(topLevel: boolean): void {
    const s = this.src;
    let depth = 0;
    for (;;) {
      this.skipTrivia();
      if (this.pos >= s.length) {
        if (!topLevel) throw new TsStripError('Unexpected end of input', this.pos);
        return;
      }
      const start = this.pos;
      const c = s.charCodeAt(start);
      if (isIdStart(c) || c === 92) {
        while (this.pos < s.length && (isIdPart(s.charCodeAt(this.pos)) || s.charCodeAt(this.pos) === 92)) this.pos++;
        this.push('name', start, this.pos);
      } else if (c === 35 && isIdStart(s.charCodeAt(start + 1))) {
        this.pos++;
        while (this.pos < s.length && isIdPart(s.charCodeAt(this.pos))) this.pos++;
        this.push('private', start, this.pos);
      } else if (c >= 48 && c <= 57) {
        this.readNumber();
      } else if (c === 46 && s.charCodeAt(start + 1) >= 48 && s.charCodeAt(start + 1) <= 57) {
        this.readNumber();
      } else if (c === 34 || c === 39) {
        this.readString(c);
      } else if (c === 96) {
        this.pos++;
        let partStart = start;
        while (this.readTemplatePart(partStart)) {
          this.run(false);
          this.out.pop(); // the `}` closing `${…}` is part of the next template token
          partStart = this.pos - 1;
        }
      } else if (c === 47 && this.regexAllowed()) {
        this.readRegex();
      } else if (c === 60 && this.jsx && this.regexAllowed() && this.jsxStartsHere()) {
        this.readJsxElement();
      } else {
        const p = PUNCTS.find((x) => s.startsWith(x, start));
        // `?.` followed by a digit is a conditional + number (`a?.5:b`).
        const len = p && !(p === '?.' && /\d/.test(s[start + 2] ?? '')) ? p.length : 1;
        this.pos += len;
        this.push('punct', start, this.pos);
        const v = s[start]!;
        if (len === 1 && v === '{') depth++;
        else if (len === 1 && v === '}') {
          if (depth === 0 && !topLevel) return; // closes the caller's `${` or JSX `{`
          depth--;
        }
      }
    }
  }

  private jsxStartsHere(): boolean {
    const m = /^<\s*([A-Za-z_$][\w$.:-]*|>)(\s*(,|extends\b))?/.exec(this.src.slice(this.pos, this.pos + 200));
    return m !== null && m[3] === undefined;
  }

  /** Emits the JSX text up to and including `{`, the container's tokens, then its `}` as JSX. */
  private readJsxContainer(textStart: number): void {
    this.push('jsx', textStart, this.pos + 1);
    this.pos++;
    this.run(false);
    this.out[this.out.length - 1]!.kind = 'jsx';
  }

  /** Reads one JSX element (or fragment) starting at `<`. */
  private readJsxElement(): void {
    const s = this.src;
    let textStart = this.pos;
    this.pos++; // '<'
    // Opening tag: name and attributes.
    const nameMatch = /^\s*([A-Za-z_$][\w$.:-]*)?/.exec(s.slice(this.pos))!;
    const tagName = nameMatch[1] ?? '';
    this.pos += nameMatch[0].length;
    for (;;) {
      const ch = s[this.pos];
      if (ch === undefined) throw new TsStripError('Unterminated JSX element', textStart);
      if (ch === '{') {
        this.readJsxContainer(textStart);
        textStart = this.pos;
      } else if (ch === '"' || ch === "'") {
        const end = s.indexOf(ch, this.pos + 1);
        if (end === -1) throw new TsStripError('Unterminated JSX attribute', this.pos);
        this.pos = end + 1;
      } else if (ch === '/' && s[this.pos + 1] === '>') {
        this.pos += 2;
        this.push('jsx', textStart, this.pos);
        return;
      } else if (ch === '>') {
        this.pos++;
        break;
      } else if (ch === '<') {
        throw new TsStripError('Unexpected < in JSX tag', this.pos);
      } else this.pos++;
    }
    // Children until the matching closing tag.
    for (;;) {
      const ch = s[this.pos];
      if (ch === undefined) throw new TsStripError('Unterminated JSX contents', textStart);
      if (ch === '{') {
        this.readJsxContainer(textStart);
        textStart = this.pos;
      } else if (ch === '<' && s[this.pos + 1] === '/') {
        const close = s.indexOf('>', this.pos);
        if (close === -1) throw new TsStripError('Unterminated JSX closing tag', this.pos);
        const closeName = s.slice(this.pos + 2, close).trim();
        if (closeName !== tagName) throw new TsStripError(`Expected corresponding JSX closing tag for <${tagName}>`, this.pos);
        this.pos = close + 1;
        this.push('jsx', textStart, this.pos);
        return;
      } else if (ch === '<') {
        if (this.pos > textStart) this.push('jsx', textStart, this.pos);
        this.readJsxElement();
        textStart = this.pos;
      } else this.pos++;
    }
  }
}

/** Tokenizes TypeScript (and TSX when `jsx`). Throws {@link TsStripError} on malformed input. */
export function tokenizeTs(source: string, jsx: boolean): Token[] {
  const t = new Tokenizer(source, jsx);
  t.run(true);
  return t.out;
}
