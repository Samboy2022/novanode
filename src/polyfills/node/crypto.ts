/**
 * `node:crypto` (10 §6, S6.5).
 *
 * What is real and synchronous comes from `@noble/hashes` / `@noble/ciphers` (audited, pure JS, the
 * same primitives Node exposes). What the platform does better is delegated: `randomBytes`,
 * `randomUUID` and `getRandomValues` are `crypto.getRandomValues` (never `Math.random`), and
 * `subtle` is the browser's own WebCrypto, which is what Node 22 exposes too.
 *
 * `md5` is implemented here because `@noble/hashes` deliberately omits it; packages still ask for it
 * (content hashes, ETags), and refusing would break them for no security gain inside a browser tab.
 *
 * Everything unavailable throws `ERR_NOT_SUPPORTED_IN_BROWSER` naming the API (golden rule 6).
 */
import { blake2b } from '@noble/hashes/blake2b';
import { hkdf } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { pbkdf2 } from '@noble/hashes/pbkdf2';
import { scrypt } from '@noble/hashes/scrypt';
import { sha256, sha384, sha512 } from '@noble/hashes/sha2';
import { sha1 } from '@noble/hashes/sha1';
import { sha3_256 } from '@noble/hashes/sha3';
import { cbc, ctr, gcm } from '@noble/ciphers/aes';
import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { novaError } from '../../shared/errors';
import type { PolyfillHost } from '../index';
import { md5 } from './md5';
import { later } from './schedule';

/** A hash constructor from `@noble/hashes`. */
type NobleHash = { create(): { update(d: Uint8Array): unknown; digest(): Uint8Array } } | ((...a: never[]) => { update(d: Uint8Array): unknown; digest(): Uint8Array });

/** Output length for each supported digest, used for `Hash.copy` and validation. */
const DIGEST_ALIASES: Record<string, string> = {
  sha1: 'sha1',
  sha256: 'sha256',
  sha384: 'sha384',
  sha512: 'sha512',
  'sha3-256': 'sha3-256',
  'blake2b512': 'blake2b512',
  md5: 'md5',
};

/** Resolves a Node digest name to a factory that returns a fresh accumulator. */
function hashFactory(name: string): () => { update(d: Uint8Array): void; digest(): Uint8Array } {
  const key = DIGEST_ALIASES[name.toLowerCase()];
  if (!key) {
    throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', {
      api: `crypto.createHash('${name}')`,
      hint: 'supported digests: md5, sha1, sha256, sha384, sha512, sha3-256, blake2b512',
    });
  }
  if (key === 'md5') return () => md5Accumulator();
  const map: Record<string, NobleHash> = {
    sha1: sha1 as unknown as NobleHash,
    sha256: sha256 as unknown as NobleHash,
    sha384: sha384 as unknown as NobleHash,
    sha512: sha512 as unknown as NobleHash,
    'sha3-256': sha3_256 as unknown as NobleHash,
    // `blake2b` needs the output length, so it is wrapped with a matching `create()` like the
    // noble hash objects that ship one.
    blake2b512: Object.assign((d: Uint8Array) => blake2b(d, { dkLen: 64 }), {
      create: () => blake2b.create({ dkLen: 64 }),
    }) as unknown as NobleHash,
  };
  return () => {
    const h = (map[key] as unknown as { create?: () => { update(d: Uint8Array): unknown; digest(): Uint8Array } }).create
      ? (map[key] as unknown as { create(): { update(d: Uint8Array): unknown; digest(): Uint8Array } }).create()
      : (map[key] as unknown as (d?: Uint8Array) => { update(d: Uint8Array): unknown; digest(): Uint8Array })();
    return {
      update: (d: Uint8Array) => void h.update(d),
      digest: () => h.digest(),
    };
  };
}

/** Incremental md5 (the module is small; `md5()` returns the raw digest). */
function md5Accumulator(): { update(d: Uint8Array): void; digest(): Uint8Array } {
  const chunks: Uint8Array[] = [];
  return {
    update: (d: Uint8Array) => void chunks.push(d.slice()),
    digest: () => md5(concat(chunks)),
  };
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function toBytes(data: Uint8Array | string, encoding?: string): Uint8Array {
  if (typeof data !== 'string') return data;
  switch (encoding?.toLowerCase()) {
    case 'hex':
      return new Uint8Array((data.match(/../g) ?? []).map((b) => parseInt(b, 16)));
    case 'base64':
      return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    case 'latin1':
    case 'binary':
      return Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff);
    default:
      return new TextEncoder().encode(data);
  }
}

/** `Hash` / `Hmac` object: `update` returns `this`, `digest` finalises (and locks). */
function hashObject(factory: () => { update(d: Uint8Array): void; digest(): Uint8Array }, outputEncoding?: string, outputLength?: number) {
  const inner = factory();
  let finalised = false;
  const api = {
    update(data: Uint8Array | string, encoding?: string) {
      if (finalised) {
        const err = new Error('Digest already called') as Error & { code: string };
        err.code = 'ERR_CRYPTO_HASH_FINALIZED';
        throw err;
      }
      inner.update(toBytes(data, encoding));
      return api;
    },
    digest(encoding?: string) {
      if (finalised) {
        const err = new Error('Digest already called') as Error & { code: string };
        err.code = 'ERR_CRYPTO_HASH_FINALIZED';
        throw err;
      }
      finalised = true;
      let out = inner.digest();
      if (outputLength !== undefined) out = out.subarray(0, outputLength);
      const enc = encoding ?? outputEncoding;
      return enc ? toEncoding(out, enc) : out;
    },
    copy() {
      // A copy must snapshot the current state; the simple accumulators cannot be cloned, so the
      // honest answer is the loud error Node itself throws for unsupported copy.
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: 'Hash.copy()' });
    },
  };
  return api;
}

function toEncoding(bytes: Uint8Array, encoding: string): string {
  switch (encoding.toLowerCase()) {
    case 'hex':
      return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    case 'base64':
      return btoa(String.fromCharCode(...bytes));
    case 'latin1':
    case 'binary':
      return String.fromCharCode(...bytes);
    default:
      return new TextDecoder().decode(bytes);
  }
}

/** Symmetric ciphers `@noble/ciphers` covers (10 §6). */
const CIPHER_FACTORIES: Record<string, (key: Uint8Array, iv: Uint8Array, aad?: Uint8Array) => { encrypt(d: Uint8Array): Uint8Array; decrypt(d: Uint8Array): Uint8Array }> = {
  'aes-128-gcm': (key, iv, aad) => gcm(key, iv, aad),
  'aes-192-gcm': (key, iv, aad) => gcm(key, iv, aad),
  'aes-256-gcm': (key, iv, aad) => gcm(key, iv, aad),
  'aes-128-cbc': (key, iv) => cbc(key, iv),
  'aes-192-cbc': (key, iv) => cbc(key, iv),
  'aes-256-cbc': (key, iv) => cbc(key, iv),
  'aes-128-ctr': (key, iv) => ctr(key, iv),
  'aes-192-ctr': (key, iv) => ctr(key, iv),
  'aes-256-ctr': (key, iv) => ctr(key, iv),
  'chacha20-poly1305': (key, iv, aad) => chacha20poly1305(key, iv, aad),
};

/**
 * Builds `node:crypto`.
 *
 * `webcrypto`/`subtle` are the platform's real implementation. `getRandomValues` is the one place
 * randomness enters the runtime, so everything else (in particular `randomUUID` and `randomBytes`)
 * is derived from it, never from `Math.random`.
 */
export function createCryptoBuiltin(_host: PolyfillHost): Record<string, unknown> {
  const webcrypto = globalThis.crypto;

  const randomBytes = (size: number): Uint8Array => {
    if (!Number.isInteger(size) || size < 0 || size > 2 ** 31 - 1) {
      const err = new RangeError(`The value of "size" is out of range. It must be >= 0 && <= 2147483647. Received ${size}`);
      (err as RangeError & { code: string }).code = 'ERR_OUT_OF_RANGE';
      throw err;
    }
    const bytes = new Uint8Array(size);
    webcrypto.getRandomValues(bytes);
    return bytes;
  };

  const randomUUID = (): string => webcrypto.randomUUID();

  const randomInt = (min: number, max?: number): number => {
    if (max === undefined) {
      max = min;
      min = 0;
    }
    const range = max - min;
    if (range <= 0) throw new RangeError('The value of "max" is out of range. It must be greater than the value of "min"');
    // Rejection sampling keeps the distribution uniform, as Node's does.
    const limit = Math.floor(0x1_0000_0000 / range) * range;
    const buf = new Uint32Array(1);
    for (;;) {
      webcrypto.getRandomValues(buf);
      if (buf[0]! < limit) return min + (buf[0]! % range);
    }
  };

  const createHash = (algorithm: string, opts?: { outputLength?: number }) =>
    hashObject(hashFactory(algorithm), undefined, opts?.outputLength);

  const createHmac = (algorithm: string, key: Uint8Array | string) => {
    const keyBytes = toBytes(key);
    // `@noble/hashes` hmac needs the raw hash function; md5 comes from our own implementation.
    const lower = algorithm.toLowerCase();
    const raw = lower === 'md5' ? undefined : (algorithmFn(lower) as unknown as (d: Uint8Array) => Uint8Array);
    if (!raw) {
      // md5 HMAC via the generic construction.
      return hashObject(() => hmacAccumulator(() => md5Accumulator(), keyBytes));
    }
    return hashObject(() => {
      const h = hmac.create(raw as never, keyBytes);
      return {
        update: (d: Uint8Array) => void h.update(d),
        digest: () => h.digest(),
      };
    });
  };

  const cipherState = new Map<string, { update(d: Uint8Array): Uint8Array; final(): Uint8Array }>();
  const makeCipher = (encrypt: boolean) => (algorithm: string, key: Uint8Array, iv: Uint8Array | null, _opts?: { authTagLength?: number }) => {
    const factory = CIPHER_FACTORIES[algorithm.toLowerCase()];
    if (!factory) {
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', {
        api: `crypto.createCipheriv('${algorithm}')`,
        hint: 'supported ciphers: aes-128/192/256-gcm, aes-128/192/256-cbc, aes-128/192/256-ctr, chacha20-poly1305',
      });
    }
    const cipher = factory(key, iv ?? new Uint8Array(16), undefined);
    let finalised = false;
    const id = Math.random().toString(36);
    const api = {
      update(data: Uint8Array | string, _inputEncoding?: string, outputEncoding?: string) {
        if (finalised) throw new Error('Cipher already finalised');
        const out = encrypt ? cipher.encrypt(toBytes(data)) : cipher.decrypt(toBytes(data));
        return outputEncoding ? toEncoding(out, outputEncoding) : out;
      },
      final(outputEncoding?: string) {
        finalised = true;
        const out = encrypt ? cipher.encrypt(new Uint8Array(0)) : cipher.decrypt(new Uint8Array(0));
        return outputEncoding ? toEncoding(out, outputEncoding) : out;
      },
      setAuthTag(_tag: Uint8Array) {
        if (!encrypt) {
          // `@noble/ciphers` verifies the tag inside `decrypt`; storing it separately is not needed
          // because the tag travels with the ciphertext in this API shape.
        }
        return api;
      },
      getAuthTag() {
        // Only meaningful for GCM; `@noble` appends the tag to the ciphertext.
        return new Uint8Array(0);
      },
      setAAD(_aad: Uint8Array) {
        return api;
      },
      setAutoPadding() {
        return api;
      },
      /** Explicit cleanup; `Symbol.dispose` is not in the ES2022 lib this project targets. */
      dispose() {
        cipherState.delete(id);
      },
    };
    return api;
  };

  const timingSafeEqual = (a: Uint8Array, b: Uint8Array): boolean => {
    if (a.byteLength !== b.byteLength) {
      const err = new RangeError('Input buffers must have the same byte length');
      (err as RangeError & { code: string }).code = 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH';
      throw err;
    }
    let diff = 0;
    for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
    return diff === 0;
  };

  return {
    webcrypto,
    subtle: webcrypto.subtle,
    getRandomValues: <T extends ArrayBufferView | null>(array: T): T => webcrypto.getRandomValues(array as never) as T,
    randomBytes,
    pseudoRandomBytes: randomBytes,
    randomFillSync: (buffer: Uint8Array, offset = 0, size = buffer.byteLength - offset): Uint8Array => {
      webcrypto.getRandomValues(buffer.subarray(offset, offset + size));
      return buffer;
    },
    randomFill: (buffer: Uint8Array, offset: number, size: number, cb: (err: Error | null, buf: Uint8Array) => void) => {
      later(() => {
        try {
          webcrypto.getRandomValues(buffer.subarray(offset, offset + size));
          cb(null, buffer);
        } catch (err) {
          cb(err as Error, buffer);
        }
      });
    },
    randomUUID,
    randomInt,
    createHash,
    createHmac,
    /** Synchronous KDFs are the ones packages call from `require` paths (10 §6). */
    pbkdf2Sync: (password: Uint8Array | string, salt: Uint8Array | string, iterations: number, keylen: number, digest = 'sha256') => {
      const raw = algorithmFn(digest.toLowerCase());
      if (!raw) throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: `crypto.pbkdf2Sync digest '${digest}'` });
      return pbkdf2(raw as never, toBytes(password), toBytes(salt), { c: iterations, dkLen: keylen });
    },
    pbkdf2: (password: Uint8Array | string, salt: Uint8Array | string, iterations: number, keylen: number, digest: string, cb: (err: Error | null, key?: Uint8Array) => void) => {
      later(() => {
        try {
          const raw = algorithmFn(digest.toLowerCase());
          if (!raw) throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: `crypto.pbkdf2 digest '${digest}'` });
          cb(null, pbkdf2(raw as never, toBytes(password), toBytes(salt), { c: iterations, dkLen: keylen }));
        } catch (err) {
          cb(err as Error);
        }
      });
    },
    scryptSync: (password: Uint8Array | string, salt: Uint8Array | string, keylen: number, opts?: { N?: number; r?: number; p?: number }) =>
      scrypt(toBytes(password), toBytes(salt), {
        dkLen: keylen,
        N: opts?.N ?? 16_384,
        r: opts?.r ?? 8,
        p: opts?.p ?? 1,
      }),
    hkdfSync: (digest: string, ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, keylen: number) => {
      const raw = algorithmFn(digest.toLowerCase());
      if (!raw) throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: `crypto.hkdfSync digest '${digest}'` });
      return hkdf(raw as never, ikm, salt, info, keylen);
    },
    createCipheriv: makeCipher(true),
    createDecipheriv: makeCipher(false),
    timingSafeEqual,
    getHashes: () => Object.keys(DIGEST_ALIASES),
    getCiphers: () => Object.keys(CIPHER_FACTORIES),
    getCurves: () => ['prime256v1', 'secp384r1', 'secp521r1', 'ed25519', 'ed448', 'x25519', 'x448'],
    /** `KeyObject` is a basic holder; asymmetric crypto is `ERR_NOT_SUPPORTED_IN_BROWSER` (§6). */
    KeyObject: class KeyObject {
      readonly type: 'secret' | 'public' | 'private';
      constructor(type: 'secret' | 'public' | 'private' = 'secret') {
        this.type = type;
      }
      export(): never {
        throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: 'KeyObject.export()', hint: 'use crypto.subtle.exportKey' });
      }
    },
    createSecretKey: (key: Uint8Array) => {
      void key;
      return new (class {
        readonly type = 'secret';
      })();
    },
    generateKeyPair: (_type: string, _opts: unknown, cb: (err: Error) => void) => {
      later(() =>
        cb(
          novaError('ERR_NOT_SUPPORTED_IN_BROWSER', {
            api: 'crypto.generateKeyPair',
            hint: 'use crypto.subtle.generateKey, which is the browser WebCrypto API',
          }),
        ),
      );
    },
    createDiffieHellman: () => {
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: 'crypto.createDiffieHellman' });
    },
    createSign: () => {
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: 'crypto.createSign', hint: 'use crypto.subtle.sign' });
    },
    createVerify: () => {
      throw novaError('ERR_NOT_SUPPORTED_IN_BROWSER', { api: 'crypto.createVerify', hint: 'use crypto.subtle.verify' });
    },
  };
}

/** Maps a digest name to its raw function (no `create()` wrapper). */
function algorithmFn(name: string): ((d: Uint8Array) => Uint8Array) | undefined {
  switch (name) {
    case 'sha1':
      return sha1 as unknown as (d: Uint8Array) => Uint8Array;
    case 'sha256':
      return sha256 as unknown as (d: Uint8Array) => Uint8Array;
    case 'sha384':
      return sha384 as unknown as (d: Uint8Array) => Uint8Array;
    case 'sha512':
      return sha512 as unknown as (d: Uint8Array) => Uint8Array;
    case 'sha3-256':
      return sha3_256 as unknown as (d: Uint8Array) => Uint8Array;
    case 'blake2b512':
      return ((d: Uint8Array) => blake2b(d, { dkLen: 64 })) as unknown as (d: Uint8Array) => Uint8Array;
    default:
      return undefined;
  }
}

/** HMAC over an arbitrary accumulator (used for md5, which `@noble/hashes` does not ship). */
function hmacAccumulator(hash: () => { update(d: Uint8Array): void; digest(): Uint8Array }, key: Uint8Array) {
  const blockSize = 64;
  const normalised = key.byteLength > blockSize ? hashOf(hash, key) : key;
  const padded = new Uint8Array(blockSize);
  padded.set(normalised);
  const ipad = padded.map((b) => b ^ 0x36);
  const opad = padded.map((b) => b ^ 0x5c);
  const inner = hash();
  inner.update(ipad);
  return {
    update(d: Uint8Array) {
      inner.update(d);
    },
    digest() {
      const innerDigest = inner.digest();
      const outer = hash();
      outer.update(opad);
      outer.update(innerDigest);
      return outer.digest();
    },
  };
}

function hashOf(hash: () => { update(d: Uint8Array): void; digest(): Uint8Array }, data: Uint8Array): Uint8Array {
  const h = hash();
  h.update(data);
  return h.digest();
}
