// AC1: generic declarations, calls and the generic-vs-comparison rule.
function identity<T>(value: T): T {
  return value;
}
const pair = <A, B>(a: A, b: B): [A, B] => [a, b];
const n = identity<number>(5);
const m = new Map<string, Array<{ id: number }>>();
const lessThan = n < 10 && n > (3);
const chained = identity<string>('x').toUpperCase();
const tagged = identity<string>`template`;
const nested = identity<Map<string, Set<number>>>(new Map());
if (n < 3) {
  console.log(n > 1);
}
export { pair, m, lessThan, chained, tagged, nested };
