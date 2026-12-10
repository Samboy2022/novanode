/**
 * `node:assert` and `node:assert/strict` (10 §2, S6.3).
 *
 * Ported rather than vendored because assert's value is its *messages*: a package that catches
 * `AssertionError` and prints it must see Node's text and `code` (`ERR_ASSERTION`), so the shapes
 * here follow Node 22: `actual`, `expected`, `operator`, `generatedMessage`.
 *
 * `assert/strict` is the same module with `equal`/`deepEqual`/`notEqual`/`notDeepEqual` aliased to
 * their strict forms, exactly as Node does.
 */
import { inspect } from 'node-inspect-extracted';
import { deepEqual } from './util';

/** Node's `AssertionError`. */
export class AssertionError extends Error {
  code = 'ERR_ASSERTION';
  actual: unknown;
  expected: unknown;
  operator: string;
  generatedMessage: boolean;

  constructor(options: { message?: string | undefined; actual?: unknown; expected?: unknown; operator?: string; generatedMessage?: boolean }) {
    const { actual, expected, operator, generatedMessage } = options;
    const message =
      options.message ??
      generatedMessageFor(actual, expected, operator ?? 'fail');
    super(message);
    this.name = 'AssertionError';
    this.actual = actual;
    this.expected = expected;
    this.operator = operator ?? 'fail';
    this.generatedMessage = generatedMessage ?? options.message === undefined;
  }
}

type AssertFn = {
  (value: unknown, message?: string | Error): asserts value;
  ok(value: unknown, message?: string | Error): asserts value;
  equal(actual: unknown, expected: unknown, message?: string | Error): void;
  notEqual(actual: unknown, expected: unknown, message?: string | Error): void;
  strictEqual(actual: unknown, expected: unknown, message?: string | Error): void;
  notStrictEqual(actual: unknown, expected: unknown, message?: string | Error): void;
  deepEqual(actual: unknown, expected: unknown, message?: string | Error): void;
  notDeepEqual(actual: unknown, expected: unknown, message?: string | Error): void;
  deepStrictEqual(actual: unknown, expected: unknown, message?: string | Error): void;
  notDeepStrictEqual(actual: unknown, expected: unknown, message?: string | Error): void;
  throws(fn: () => unknown, expected?: unknown, message?: string | Error): void;
  doesNotThrow(fn: () => unknown, message?: string | Error): void;
  rejects(promise: Promise<unknown>, expected?: unknown, message?: string | Error): Promise<void>;
  doesNotReject(promise: Promise<unknown>, message?: string | Error): Promise<void>;
  match(value: string, regexp: RegExp, message?: string | Error): void;
  doesNotMatch(value: string, regexp: RegExp, message?: string | Error): void;
  fail(message?: string | Error): never;
  ifError(value: unknown): void;
  AssertionError: typeof AssertionError;
  strict: AssertFn;
};

/** Node's generated assertion text, per operator (10 §2 requires the messages to match). */
function generatedMessageFor(actual: unknown, expected: unknown, operator: string): string {
  const a = inspect(actual);
  const b = inspect(expected);
  switch (operator) {
    case 'strictEqual':
      return `Expected values to be strictly equal:\n\n${a} !== ${b}\n`;
    case 'notStrictEqual':
      return `Expected "actual" to be strictly unequal to: \n\n${b}\n`;
    case 'deepStrictEqual':
      return `Expected values to be strictly deep-equal:\n+ actual - expected\n\n+ ${a}\n- ${b}`;
    case 'notDeepStrictEqual':
      return `Expected "actual" not to be strictly deep-equal to:\n\n${b}\n`;
    case '==':
      return `Expected values to be equal:\n\n${a} == ${b}\n`;
    case '!=':
      return `Expected "actual" to be equal to: \n\n${b}\n`;
    case 'strictEqual-ish':
      return `${a} !== ${b}`;
    default:
      return `${a} ${operator} ${b}`;
  }
}

function failWith(actual: unknown, expected: unknown, operator: string, message?: string | Error): never {
  const text = typeof message === 'string' ? message : message instanceof Error ? message.message : undefined;
  throw new AssertionError({ message: text, actual, expected, operator });
}

/** Asserts `actual === expected` (`==` in loose mode). */
function makeAssert(strict: boolean): AssertFn {
  const eq = strict
    ? (a: unknown, b: unknown) => a === b
    : (a: unknown, b: unknown) => (a as never) == (b as never);

  const deep = (a: unknown, b: unknown): boolean => (strict ? deepEqual(a, b) : looseDeepEqual(a, b));

  const throws = (fn: () => unknown, expected?: unknown, message?: string | Error): void => {
    let threw = false;
    let caught: unknown;
    try {
      fn();
    } catch (err) {
      threw = true;
      caught = err;
    }
    if (!threw) failWith(undefined, expected ?? 'Error', 'throws', message);

    // `throws(fn, /regex/)`, `throws(fn, ErrorClass)`, `throws(fn, { code })` and
    // `throws(fn, (err) => bool)` are all documented Node forms.
    if (expected === undefined) return;
    if (expected instanceof RegExp) {
      if (!expected.test(String((caught as Error)?.message ?? caught))) failWith(caught, expected, 'throws', message);
      return;
    }
    if (typeof expected === 'function') {
      if (expected.prototype instanceof Error) {
        if (!(caught instanceof (expected as new () => Error))) failWith(caught, expected, 'throws', message);
        return;
      }
      if (!(expected as (e: unknown) => boolean)(caught)) failWith(caught, expected, 'throws', message);
      return;
    }
    if (expected !== null && typeof expected === 'object') {
      for (const [key, value] of Object.entries(expected)) {
        if ((caught as Record<string, unknown>)?.[key] !== value) failWith(caught, expected, 'throws', message);
      }
    }
  };

  const assert = ((value: unknown, message?: string | Error): void => {
    if (!value) failWith(value, true, '==', message);
  }) as AssertFn;

  Object.assign(assert, {
    ok: (value: unknown, message?: string | Error) => {
      if (!value) failWith(value, true, '==', message);
    },
    equal: (actual: unknown, expected: unknown, message?: string | Error) => {
      if (!eq(actual, expected)) failWith(actual, expected, '==', message);
    },
    notEqual: (actual: unknown, expected: unknown, message?: string | Error) => {
      if (eq(actual, expected)) failWith(actual, expected, '!=', message);
    },
    strictEqual: (actual: unknown, expected: unknown, message?: string | Error) => {
      if (actual !== expected) failWith(actual, expected, 'strictEqual', message);
    },
    notStrictEqual: (actual: unknown, expected: unknown, message?: string | Error) => {
      if (actual === expected) failWith(actual, expected, 'notStrictEqual', message);
    },
    deepEqual: (actual: unknown, expected: unknown, message?: string | Error) => {
      if (!deep(actual, expected)) failWith(actual, expected, 'deepEqual', message);
    },
    notDeepEqual: (actual: unknown, expected: unknown, message?: string | Error) => {
      if (deep(actual, expected)) failWith(actual, expected, 'notDeepEqual', message);
    },
    deepStrictEqual: (actual: unknown, expected: unknown, message?: string | Error) => {
      if (!deepEqual(actual, expected)) failWith(actual, expected, 'deepStrictEqual', message);
    },
    notDeepStrictEqual: (actual: unknown, expected: unknown, message?: string | Error) => {
      if (deepEqual(actual, expected)) failWith(actual, expected, 'notDeepStrictEqual', message);
    },
    throws,
    doesNotThrow: (fn: () => unknown, message?: string | Error) => {
      try {
        fn();
      } catch (err) {
        failWith(undefined, err, 'doesNotThrow', message);
      }
    },
    rejects: async (promise: Promise<unknown>, expected?: unknown, message?: string | Error) => {
      let caught: unknown;
      let rejected = false;
      try {
        await promise;
      } catch (err) {
        rejected = true;
        caught = err;
      }
      if (!rejected) failWith(undefined, expected ?? 'Error', 'rejects', message);
      if (expected === undefined) return;
      if (expected instanceof RegExp) {
        if (!expected.test(String((caught as Error)?.message ?? caught))) failWith(caught, expected, 'rejects', message);
        return;
      }
      if (typeof expected === 'function' && expected.prototype instanceof Error) {
        if (!(caught instanceof (expected as new () => Error))) failWith(caught, expected, 'rejects', message);
        return;
      }
      if (typeof expected === 'function') {
        if (!(expected as (e: unknown) => boolean)(caught)) failWith(caught, expected, 'rejects', message);
        return;
      }
      if (expected !== null && typeof expected === 'object') {
        for (const [key, value] of Object.entries(expected)) {
          if ((caught as Record<string, unknown>)?.[key] !== value) failWith(caught, expected, 'rejects', message);
        }
      }
    },
    doesNotReject: async (promise: Promise<unknown>, message?: string | Error) => {
      try {
        await promise;
      } catch (err) {
        failWith(undefined, err, 'doesNotReject', message);
      }
    },
    match: (value: string, regexp: RegExp, message?: string | Error) => {
      if (!regexp.test(value)) failWith(value, regexp, 'match', message);
    },
    doesNotMatch: (value: string, regexp: RegExp, message?: string | Error) => {
      if (regexp.test(value)) failWith(value, regexp, 'doesNotMatch', message);
    },
    fail: (message?: string | Error): never => {
      const text = typeof message === 'string' ? message : message?.message;
      throw new AssertionError({ message: text, actual: undefined, expected: undefined, operator: 'fail' });
    },
    ifError: (value: unknown) => {
      if (value !== null && value !== undefined) throw value;
    },
    AssertionError,
  });

  return assert;
}

/** Loose (`==`) deep comparison for `assert.deepEqual` in non-strict mode. */
function looseDeepEqual(a: unknown, b: unknown, seen = new WeakMap<object, WeakSet<object>>()): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return (a as never) == (b as never);
  }
  let seenB = seen.get(a as object);
  if (seenB?.has(b as object)) return true;
  if (!seenB) seen.set(a as object, (seenB = new WeakSet()));
  seenB.add(b as object);
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!(k in (b as object))) return false;
    if (!looseDeepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], seen)) return false;
  }
  return true;
}

/** `node:assert`. */
export const assertStrict = makeAssert(true);

/** Builds `node:assert` (loose) and `node:assert/strict` (strict, with aliases). */
export function createAssertBuiltins(): { assert: AssertFn; strict: AssertFn } {
  const loose = makeAssert(false);
  const strict = makeAssert(true);
  // `assert/strict` aliases the loose names to their strict counterparts (Node does the same).
  Object.assign(strict, {
    equal: strict.strictEqual,
    notEqual: strict.notStrictEqual,
    deepEqual: strict.deepStrictEqual,
    notDeepEqual: strict.notDeepStrictEqual,
    strict,
  });
  Object.assign(loose, { strict });
  return { assert: loose, strict };
}
