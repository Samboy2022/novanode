/**
 * `util.types` (10 §2, S6.1).
 *
 * Every predicate is answered from the value itself; none of them can be faked with `typeof`.
 * Where a Node type has no browser equivalent (`Proxy`, `External`, `CryptoKey` outside a secure
 * context) the predicate returns `false` rather than throwing, which is what packages branch on.
 */

type Predicate = (value: unknown) => boolean;

const tagOf = (value: unknown): string => Object.prototype.toString.call(value);

function isMapIterator(value: unknown): boolean {
  const tag = tagOf(value);
  return tag === '[object Map Iterator]' || (typeof value === 'object' && value !== null && Symbol.iterator in value && tag === '[object Object]' && (value as { next?: unknown }).next !== undefined && (value as { [Symbol.toStringTag]?: string })[Symbol.toStringTag] === 'Map Iterator');
}

function isSetIterator(value: unknown): boolean {
  return tagOf(value) === '[object Set Iterator]' || (value as { [Symbol.toStringTag]?: string } | null)?.[Symbol.toStringTag] === 'Set Iterator';
}

/** `util.types` for Node 22. */
export const utilTypes: Record<string, Predicate> = {
  isAnyArrayBuffer: (v) => tagOf(v) === '[object ArrayBuffer]' || tagOf(v) === '[object SharedArrayBuffer]',
  isArgumentsObject: (v) => tagOf(v) === '[object Arguments]',
  isArrayBuffer: (v) => tagOf(v) === '[object ArrayBuffer]',
  isAsyncFunction: (v) => tagOf(v) === '[object AsyncFunction]',
  isBigIntObject: (v) => tagOf(v) === '[object BigInt]',
  isBooleanObject: (v) => tagOf(v) === '[object Boolean]',
  isBoxedPrimitive: (v) => ['[object Boolean]', '[object Number]', '[object String]', '[object BigInt]', '[object Symbol]'].includes(tagOf(v)),
  isDataView: (v) => tagOf(v) === '[object DataView]',
  isDate: (v) => tagOf(v) === '[object Date]',
  isExternal: () => false,
  isFloat32Array: (v) => tagOf(v) === '[object Float32Array]',
  isFloat64Array: (v) => tagOf(v) === '[object Float64Array]',
  isGeneratorFunction: (v) => tagOf(v) === '[object GeneratorFunction]',
  isGeneratorObject: (v) => tagOf(v) === '[object Generator]',
  isInt8Array: (v) => tagOf(v) === '[object Int8Array]',
  isInt16Array: (v) => tagOf(v) === '[object Int16Array]',
  isInt32Array: (v) => tagOf(v) === '[object Int32Array]',
  isMap: (v) => tagOf(v) === '[object Map]',
  isMapIterator,
  isModuleNamespaceObject: (v) =>
    typeof v === 'object' && v !== null && Object.prototype.toString.call(v) === '[object Module]',
  isNativeError: (v) => tagOf(v).endsWith('Error]'),
  isNumberObject: (v) => tagOf(v) === '[object Number]',
  isPromise: (v) => tagOf(v) === '[object Promise]',
  isProxy: () => false,
  isRegExp: (v) => tagOf(v) === '[object RegExp]',
  isSet: (v) => tagOf(v) === '[object Set]',
  isSetIterator,
  isSharedArrayBuffer: (v) => tagOf(v) === '[object SharedArrayBuffer]',
  isStringObject: (v) => tagOf(v) === '[object String]',
  isSymbolObject: (v) => tagOf(v) === '[object Symbol]',
  isTypedArray: (v) => ArrayBuffer.isView(v) && !(v instanceof DataView),
  isUint8Array: (v) => tagOf(v) === '[object Uint8Array]',
  isUint8ClampedArray: (v) => tagOf(v) === '[object Uint8ClampedArray]',
  isUint16Array: (v) => tagOf(v) === '[object Uint16Array]',
  isUint32Array: (v) => tagOf(v) === '[object Uint32Array]',
  isWeakMap: (v) => tagOf(v) === '[object WeakMap]',
  isWeakSet: (v) => tagOf(v) === '[object WeakSet]',
  isArrayBufferView: (v) => ArrayBuffer.isView(v),
  isBigInt64Array: (v) => tagOf(v) === '[object BigInt64Array]',
  isBigUint64Array: (v) => tagOf(v) === '[object BigUint64Array]',
  isKeyObject: () => false,
  isCryptoKey: (v) => typeof v === 'object' && v !== null && tagOf(v) === '[object CryptoKey]',
  isWebAssemblyCompiledModule: (v) => v instanceof WebAssembly.Module,
};
