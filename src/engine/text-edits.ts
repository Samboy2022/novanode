/**
 * Position-preserving text edits used by every transform step (09 §4.2, §4.4).
 *
 * Every transform keeps line numbers identical to the source: removed text is replaced by
 * spaces with newlines kept, and inserted code goes on an existing line.
 */

/** Replaces every character of `text` except line breaks with a space. */
export function blankText(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out += c === 10 || c === 13 || c === 0x2028 || c === 0x2029 ? text[i] : ' ';
  }
  return out;
}

/** Counts `\n` in `text` (a `\r\n` pair counts once). */
export function countNewlines(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

interface Edit {
  start: number;
  end: number;
  text: string;
  order: number;
}

/**
 * A `magic-string`-style edit list over an immutable source. Edits may not overlap, except
 * zero-length inserts at the same position, which keep insertion order.
 */
export class TextEdits {
  private readonly edits: Edit[] = [];
  private seq = 0;

  constructor(readonly source: string) {}

  /** True when no edit was recorded. */
  get empty(): boolean {
    return this.edits.length === 0;
  }

  /** Replaces `[start, end)` with `text`. */
  replace(start: number, end: number, text: string): void {
    this.edits.push({ start, end, text, order: this.seq++ });
  }

  /** Inserts `text` before position `at`. */
  insert(at: number, text: string): void {
    this.replace(at, at, text);
  }

  /** Blanks `[start, end)` (spaces, line breaks kept). */
  blank(start: number, end: number): void {
    if (end > start) this.replace(start, end, blankText(this.source.slice(start, end)));
  }

  /**
   * Replaces `[start, end)` with `text` and pads with the line breaks the removed text had,
   * so following lines keep their numbers. `text` must not contain line breaks.
   */
  replaceKeepLines(start: number, end: number, text: string): void {
    const removed = this.source.slice(start, end);
    const lines = countNewlines(removed);
    this.replace(start, end, lines === 0 ? text : text + '\n'.repeat(lines));
  }

  /** Applies all edits and returns the new text. */
  apply(): string {
    if (this.edits.length === 0) return this.source;
    // Same start: inserts first (in order), then the widest range. An edit inside a range that
    // was already replaced is dropped (e.g. a modifier blank inside a whole-member blank).
    const sorted = [...this.edits].sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      const aIns = a.end === a.start;
      const bIns = b.end === b.start;
      if (aIns !== bIns) return aIns ? -1 : 1;
      return aIns ? a.order - b.order : b.end - a.end;
    });
    let out = '';
    let at = 0;
    for (const e of sorted) {
      if (e.start < at) continue;
      out += this.source.slice(at, e.start) + e.text;
      at = e.end;
    }
    return out + this.source.slice(at);
  }
}
