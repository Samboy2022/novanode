/**
 * `TypeScriptStripper` (09 §4.2, FR-5.4, S5.4): removes type syntax by blanking it, so every
 * runtime token keeps its line and column and no source map is needed.
 *
 * Token-driven: `tokenizeTs` → a recursive walk that knows where types can appear (declarations,
 * parameters, return types, class members, `as`/`satisfies`, `!`, type arguments). `enum`,
 * `namespace`, parameter properties and `import x = require()` are transformed on the same lines.
 * Anything it does not handle (decorators, `export =`, `<T>x` assertions, …) throws
 * {@link TsStripError}; the engine then uses the esbuild fallback (`usedFallback`).
 */
import { emitEnum, namespaceFooter, namespaceHeader, type EnumMember } from './ts-declarations';
import { NOT_EXPR_END, StripperBase, type StripOptions } from './ts-strip-base';
import { TsStripError } from './ts-tokenizer';
import { matchBracket, skipAngles } from './ts-types';

export { TsStripError };
export type { StripOptions };

class Stripper extends StripperBase {
  run(): string {
    this.block(0, this.toks.length);
    return this.edits.apply();
  }

  // ── statements ───────────────────────────────────────────────────────────────────────────
  protected override block(i: number, end: number, ns: string | null = null): void {
    let stmtStart = true;
    let ternary = 0;
    let caseColon = false;
    while (i < end) {
      const t = this.toks[i]!;
      if (stmtStart || t.nl) {
        const r = this.tsStatement(i, end, ns);
        if (r >= 0) {
          i = r;
          stmtStart = true;
          continue;
        }
      }
      const v = t.value;
      if (t.kind === 'name') {
        if (stmtStart && this.v(i + 1) === ':' && !NOT_EXPR_END.has(v)) {
          i += 2; // label
          continue;
        }
        const isLet = v === 'let' && (this.isName(i + 1) || this.v(i + 1) === '{' || this.v(i + 1) === '[');
        if ((v === 'const' || v === 'var' || isLet) && (stmtStart || t.nl) && this.v(i + 1) !== 'enum') {
          i = this.varDecl(i, end, null);
          stmtStart = this.v(i) === ';';
          continue;
        }
        if (stmtStart && (v === 'case' || v === 'default')) caseColon = true;
      } else if (t.kind === 'punct') {
        if (v === '?') ternary++;
        else if (v === ':') {
          if (ternary > 0) ternary--;
          else if (caseColon) {
            caseColon = false;
            i++;
            stmtStart = true;
            continue;
          }
        }
      }
      this.lastBraceWasBlock = false;
      i = this.step(i, stmtStart);
      stmtStart = v === ';' || this.lastBraceWasBlock;
    }
  }

  /** Handles a TS-only statement at `i`; returns the index after it, or -1. */
  protected tsStatement(i: number, end: number, ns: string | null): number {
    let j = i;
    const v0 = this.v(j);
    if (v0 === 'import') return this.importStatement(i);
    let exported = false;
    if (v0 === 'export') {
      const n1 = this.v(j + 1);
      if (n1 === 'type' && (this.v(j + 2) === '{' || this.v(j + 2) === '*')) {
        const k = this.moduleClauseEnd(j + 2);
        this.blank(i, k);
        return k;
      }
      if (n1 === '{' || n1 === '*') {
        if (ns) this.fail('export clause inside a namespace is not supported', j);
        return this.exportClause(i);
      }
      if (n1 === '=' || n1 === 'import') this.fail(`export ${n1} is not supported by the stripper`, j);
      if (n1 === 'as' && this.v(j + 2) === 'namespace') {
        const k = this.v(j + 4) === ';' ? j + 5 : j + 4;
        this.blank(i, k);
        return k;
      }
      j++;
      exported = true;
      if (this.v(j) === 'default' && (this.v(j + 1) === 'interface' || this.v(j + 1) === 'abstract')) j++;
    }
    const v = this.v(j);
    const sameLine = (k: number) => this.toks[k] !== undefined && !this.toks[k]!.nl;
    if (v === 'declare' && sameLine(j + 1) && this.isName(j + 1)) {
      const k = this.declareEnd(j);
      this.blank(i, k);
      return k;
    }
    if (v === 'interface' && this.isName(j + 1) && ['{', '<', 'extends'].includes(this.v(j + 2) ?? '')) {
      const k = this.interfaceEnd(j);
      this.blank(i, k);
      return k;
    }
    if (v === 'type' && this.isName(j + 1) && sameLine(j + 1) && (this.v(j + 2) === '=' || this.v(j + 2) === '<')) {
      const k = this.typeAliasEnd(j);
      this.blank(i, k);
      return k;
    }
    if (v === 'abstract' && this.v(j + 1) === 'class') {
      this.blank(j, j + 1);
      return this.exportedDecl(i, j + 1, exported, ns);
    }
    if ((v === 'enum' && this.isName(j + 1)) || (v === 'const' && this.v(j + 1) === 'enum')) {
      return this.enumDecl(i, j, exported, ns);
    }
    if ((v === 'namespace' || v === 'module') && this.isName(j + 1) && sameLine(j + 1)) {
      return this.namespaceDecl(i, j, exported, ns);
    }
    if (exported && ns) return this.exportedDecl(i, j, true, ns);
    return exported ? j : -1;
  }

  /** `export` inside a namespace (`const x = N.x = …`, `N.f = f`) or `export abstract class`. */
  protected exportedDecl(i: number, j: number, exported: boolean, ns: string | null): number {
    if (!exported || !ns) {
      this.lastBraceWasBlock = false;
      return this.v(j) === 'class' ? this.cls(j) : j;
    }
    this.blank(i, j);
    const v = this.v(j);
    if (v === 'const' || v === 'let' || v === 'var') return this.varDecl(j, this.toks.length, ns);
    if (v === 'function' || v === 'class' || (v === 'async' && this.v(j + 1) === 'function')) {
      const nameIdx = v === 'async' ? j + 2 : this.v(j + 1) === '*' ? j + 2 : j + 1;
      const name = this.v(nameIdx)!;
      const k = v === 'class' ? this.cls(j) : this.fn(v === 'async' ? j + 1 : j);
      this.edits.insert(this.toks[k - 1]!.end, `${ns}.${name} = ${name};`);
      return k;
    }
    this.fail('unsupported export inside namespace', j);
  }

  protected importStatement(i: number): number {
    const n1 = this.v(i + 1);
    if (n1 === '(' || n1 === '.') return -1; // import() / import.meta
    if (n1 === 'type' && (this.v(i + 2) === '{' || this.v(i + 2) === '*' || (this.isName(i + 2) && this.v(i + 2) !== 'from'))) {
      const k = this.moduleClauseEnd(i + 2);
      this.blank(i, k);
      return k;
    }
    if (this.isName(i + 1) && this.v(i + 2) === '=') {
      this.edits.replace(this.toks[i]!.start, this.toks[i]!.end, 'const ');
      return i + 1;
    }
    const k = this.moduleClauseEnd(i + 1);
    const open = this.toks.findIndex((t, idx) => idx > i && idx < k && t.value === '{');
    if (open !== -1) {
      const allTypes = this.blankTypeSpecifiers(open);
      const hasOther = this.isName(i + 1) && this.v(i + 1) !== 'type' && this.v(i + 2) === ',';
      if (allTypes && !hasOther) this.blank(i, k);
    }
    return k;
  }

  protected exportClause(i: number): number {
    const k = this.moduleClauseEnd(i + 1);
    if (this.v(i + 1) === '{' && this.blankTypeSpecifiers(i + 1) && this.v(i + 2) !== '}') this.blank(i, k);
    return k;
  }

  /** Blanks `type X [as Y]` specifiers inside `{…}`; returns true if every specifier was a type. */
  protected blankTypeSpecifiers(open: number): boolean {
    const close = matchBracket(this.toks, open) - 1;
    let j = open + 1;
    let all = true;
    while (j < close) {
      let k = j;
      while (k < close && this.v(k) !== ',') k++;
      const isType = this.v(j) === 'type' && k - j >= 2 && this.v(j + 1) !== 'as';
      if (isType) this.blank(j, k < close ? k + 1 : k);
      else all = false;
      j = k + 1;
    }
    return all;
  }

  /** End of an import/export clause: after the source string, optional `with {…}`, and `;`. */
  protected moduleClauseEnd(i: number): number {
    let j = i;
    while (j < this.toks.length) {
      const t = this.toks[j]!;
      if (t.kind === 'string') {
        j++;
        break;
      }
      if (t.value === '{') {
        j = matchBracket(this.toks, j);
        if (this.v(j) !== 'from') break;
        continue;
      }
      if (t.value === ';') break;
      j++;
    }
    if ((this.v(j) === 'with' || this.v(j) === 'assert') && this.v(j + 1) === '{') j = matchBracket(this.toks, j + 1);
    if (this.v(j) === ';') j++;
    return j;
  }

  protected declareEnd(j: number): number {
    const kind = this.v(j + 1);
    let k: number;
    if (kind === 'module' || kind === 'namespace' || kind === 'global') {
      k = j + 2;
      while (k < this.toks.length && this.v(k) !== '{' && this.v(k) !== ';') k++;
      if (this.v(k) === '{') k = matchBracket(this.toks, k);
    } else if (kind === 'class' || kind === 'enum' || kind === 'interface' || kind === 'abstract' || kind === 'const' && this.v(j + 2) === 'enum') {
      k = j + 2;
      while (k < this.toks.length && this.v(k) !== '{') k = this.v(k) === '<' ? Math.max(skipAngles(this.toks, k, true), k + 1) : k + 1;
      k = matchBracket(this.toks, k);
    } else if (kind === 'function') {
      k = j + 2;
      while (k < this.toks.length && this.v(k) !== '(') k++;
      k = matchBracket(this.toks, k);
      if (this.v(k) === ':') k = this.types.type(k + 1);
    } else if (kind === 'const' || kind === 'let' || kind === 'var') {
      k = j + 2;
      for (;;) {
        k++;
        if (this.v(k) === ':') k = this.types.type(k + 1);
        if (this.v(k) !== ',') break;
        k++;
      }
    } else if (kind === 'type') {
      k = this.typeAliasEnd(j + 1);
    } else {
      this.fail(`Unsupported declare ${kind}`, j + 1);
    }
    if (this.v(k) === ';') k++;
    return k;
  }

  protected interfaceEnd(j: number): number {
    let k = j + 2;
    while (k < this.toks.length && this.v(k) !== '{') {
      if (this.v(k) === '<') k = skipAngles(this.toks, k, true);
      else if (this.v(k) === 'extends' || this.v(k) === ',') k = this.types.type(k + 1, true);
      else this.fail('Unexpected token in interface heading', k);
      if (k < 0) this.fail('Bad interface type parameters', j);
    }
    return matchBracket(this.toks, k);
  }

  protected typeAliasEnd(j: number): number {
    let k = j + 2;
    if (this.v(k) === '<') k = skipAngles(this.toks, k, true);
    if (k < 0 || this.v(k) !== '=') this.fail('Expected = in type alias', j);
    k = this.types.type(k + 1);
    if (this.v(k) === ';') k++;
    return k;
  }

  protected enumDecl(i: number, j: number, exported: boolean, ns: string | null): number {
    const enumIdx = this.v(j) === 'const' ? j + 1 : j;
    const name = this.v(enumIdx + 1)!;
    const open = enumIdx + 2;
    if (this.v(open) !== '{') this.fail('Expected { after enum name', open);
    const close = matchBracket(this.toks, open) - 1;
    const members: EnumMember[] = [];
    let k = open + 1;
    while (k < close) {
      const t = this.toks[k]!;
      if (t.kind !== 'name' && t.kind !== 'string') this.fail('Unsupported enum member', k);
      const memberName = t.kind === 'string' ? (JSON.parse(t.value.replace(/^'|'$/g, '"')) as string) : t.value;
      k++;
      let init: string | null = null;
      let isString = false;
      if (this.v(k) === '=') {
        const s = k + 1;
        let e = s;
        let depth = 0;
        while (e < close && !(depth === 0 && this.v(e) === ',')) {
          const vv = this.v(e);
          if (vv === '(' || vv === '[' || vv === '{') depth++;
          else if (vv === ')' || vv === ']' || vv === '}') depth--;
          e++;
        }
        init = this.src.slice(this.toks[s]!.start, this.toks[e - 1]!.end);
        isString = e === s + 1 && (this.toks[s]!.kind === 'string' || this.toks[s]!.kind === 'template');
        k = e;
      }
      members.push({ name: memberName, init, isString });
      if (this.v(k) === ',') k++;
    }
    const startTok = exported && !ns ? j : i;
    let text = emitEnum(name, members);
    if (ns && exported) text += `${ns}.${name} = ${name};`;
    this.edits.replaceKeepLines(this.toks[startTok]!.start, this.toks[close]!.end, text);
    return close + 1;
  }

  protected namespaceDecl(i: number, j: number, exported: boolean, ns: string | null): number {
    const names: string[] = [];
    let k = j + 1;
    for (;;) {
      if (!this.isName(k)) this.fail('Expected namespace name', k);
      names.push(this.v(k)!);
      k++;
      if (this.v(k) !== '.') break;
      k++;
    }
    if (this.v(k) !== '{') this.fail('Expected { after namespace name', k);
    const close = matchBracket(this.toks, k) - 1;
    this.block(k + 1, close, names[names.length - 1]!);
    let valueTokens = false;
    for (let x = k + 1; x < close; x++) if (!this.blanked[x]) valueTokens = true;
    if (!valueTokens) {
      this.blank(i, close + 1);
      return close + 1;
    }
    const startTok = exported && !ns ? j : i;
    this.edits.replaceKeepLines(this.toks[startTok]!.start, this.toks[k]!.end, namespaceHeader(names));
    let footer = namespaceFooter(names);
    if (ns && exported) footer += `${ns}.${names[0]} = ${names[0]};`;
    this.edits.replace(this.toks[close]!.start, this.toks[close]!.end, footer);
    return close + 1;
  }

}


/** Strips TypeScript syntax from `source`, keeping every runtime token at the same line/column. */
export function stripTypeScript(source: string, opts: StripOptions = {}): string {
  return new Stripper(source, opts).run();
}
