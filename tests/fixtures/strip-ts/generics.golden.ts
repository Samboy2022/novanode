// AC1: generic declarations, calls and the generic-vs-comparison rule.
function identity   (value   )    {
  return value;
}
const pair =       (a   , b   )         => [a, b];
const n = identity        (5);
const m = new Map                               ();
const lessThan = n < 10 && n > (3);
const chained = identity        ('x').toUpperCase();
const tagged = identity        `template`;
const nested = identity                          (new Map());
if (n < 3) {
  console.log(n > 1);
}
export { pair, m, lessThan, chained, tagged, nested };
