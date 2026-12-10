/**
 * Glob → RegExp, shared by `fs.glob`/`globSync`, `path.matchesGlob` and `fs.promises.glob` (10 §4).
 *
 * Supports `*`, `?`, `**` and `[...]` classes, the subset Node 22 documents. `**` means "any number
 * of path segments", so `**\/*.js` does not match `a/b/c.txt` — a plain `.*` would.
 */

/** Converts a glob pattern to an anchored `RegExp`. */
export function globToRegExp(pattern: string): RegExp {
  let src = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          src += '(?:.*/)?';
          i += 2;
        } else {
          src += '.*';
          i += 1;
        }
      } else {
        src += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      src += '[^/]';
      continue;
    }
    if (ch === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end === -1) {
        src += '\\[';
        continue;
      }
      let cls = pattern.slice(i + 1, end);
      if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
      src += `[${cls}]`;
      i = end;
      continue;
    }
    src += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${src}$`);
}
