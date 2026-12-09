// AC1: type annotations and type-only syntax are blanked in place.
import type { Server } from 'node:http';
import { type IncomingMessage, readFileSync } from 'node:fs';
export type { Server };

let count: number = 0;
const names: Array<string> = [], ids: Map<string, Set<number>> = new Map();
let definite!: string;
declare const injected: { readonly flag: boolean };

function add(a: number, b?: number, ...rest: number[]): number {
  return a + (b ?? 0) + rest.length;
}

const arrow = (x: string, y: number = 1): string => x.repeat(y);
const asyncArrow = async (url: string): Promise<void> => {};
const guard = (v: unknown): v is string => typeof v === 'string';
const asserted = (count as unknown as number) + (injected!.flag ? 1 : 0);
const config = { port: 3000, host: 'localhost' } satisfies Record<string, unknown>;
const el = document.getElementById('x')!;
const tuple: [a: string, b?: number] = ['a'];
const fnType: (input: string) => number = (s) => s.length;
let u: string | undefined | null;
let cond: T extends string ? 'yes' : 'no';
for (const [k, v] of Object.entries<number>({ a: 1 })) count += v;
try {
  readFileSync('/x');
} catch (err: unknown) {
  count--;
}
function withThis(this: Window, n: number) {
  return n;
}
export { add, arrow, asyncArrow, guard, asserted, config, el, tuple, fnType, withThis };
