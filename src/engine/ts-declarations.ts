/**
 * Code generation for the TypeScript constructs that are transformed rather than blanked
 * (09 §4.2): `enum` and `namespace`. Output goes on one line so line numbers do not move.
 */

/** One enum member: its name and initializer source (or `null` for auto-increment). */
export interface EnumMember {
  name: string;
  init: string | null;
  /** True when the initializer is a string or template literal (no reverse mapping). */
  isString: boolean;
}

const IDENT = /^[A-Za-z_$][\w$]*$/;

/**
 * Emits `var E;(function (E) {…})(E || (E = {}));` with TypeScript's runtime shape: numeric members
 * get a reverse mapping (`E[E["A"] = 0] = "A"`), string members do not. Members are also locals
 * inside the IIFE so later initializers can refer to earlier members by name.
 */
export function emitEnum(name: string, members: readonly EnumMember[], declare = 'var'): string {
  const locals = members.filter((m) => IDENT.test(m.name) && m.name !== name).map((m) => m.name);
  let body = locals.length > 0 ? `var ${locals.join(', ')};` : '';
  let nextAuto: string = '0';
  for (const m of members) {
    const key = JSON.stringify(m.name);
    const local = IDENT.test(m.name) && m.name !== name ? `${m.name} = ` : '';
    if (m.init !== null && m.isString) {
      body += `${name}[${key}] = ${local}${m.init};`;
      nextAuto = 'NaN';
      continue;
    }
    const value = m.init ?? nextAuto;
    body += `${name}[${name}[${key}] = ${local}${value}] = ${key};`;
    const literal = /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : null;
    nextAuto = literal !== null ? String(literal + 1) : `${name}[${key}] + 1`;
  }
  return `${declare} ${name};(function (${name}) {${body}})(${name} || (${name} = {}));`;
}

/** Opening text of a (possibly dotted) namespace: `var A;(function (A) {let B;(function (B) {`. */
export function namespaceHeader(names: readonly string[], declare = 'var'): string {
  return names.map((n, i) => `${i === 0 ? declare : 'let'} ${n};(function (${n}) {`).join('');
}

/** Closing text matching {@link namespaceHeader}. */
export function namespaceFooter(names: readonly string[]): string {
  let out = '';
  for (let i = names.length - 1; i >= 1; i--) {
    const n = names[i]!;
    const parent = names[i - 1]!;
    out += `})(${n} = ${parent}.${n} || (${parent}.${n} = {}));`;
  }
  const root = names[0]!;
  return out + `})(${root} || (${root} = {}));`;
}
