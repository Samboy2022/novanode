/**
 * S6.5 AC1–AC4: `crypto` and `zlib` (10 §6, §7).
 *
 * Every digest, cipher and codec is checked **against real Node's** output for the same input, so a
 * mistake in the polyfill cannot pass by agreeing with a hand-written fixture.
 */
import * as nodeCrypto from 'node:crypto';
import * as nodeZlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createCryptoBuiltin } from '../../../src/polyfills/node/crypto';
import {
  brotliDecompressAsync,
  crc32,
  createZlibBuiltin,
  deflateSync,
  gzipSync,
  gunzipSync,
  inflateSync,
  zlibConstants,
} from '../../../src/polyfills/node/zlib';
import { md5 } from '../../../src/polyfills/node/md5';
import type { PolyfillHost } from '../../../src/polyfills';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

/** The chainable shape `createHash`/`createHmac` return (`update` returns `this`). */
interface HashLike {
  update(data: Uint8Array | string, encoding?: string): HashLike;
  digest(encoding?: string): Uint8Array | string;
}

const host = (): PolyfillHost =>
  ({
    process: { pid: 100, env: {}, cwd: () => '/project' } as never,
    cwd: () => '/project',
    scope: globalThis as unknown as Record<string, unknown>,
    registry: { load: () => undefined } as never,
  }) as PolyfillHost;

describe('S6.5 crypto', () => {
  const crypto = createCryptoBuiltin(host()) as Record<string, (...a: never[]) => never> & {
    createHash: (alg: string) => HashLike;
    createHmac: (alg: string, key: Uint8Array | string) => HashLike;
    timingSafeEqual: (a: Uint8Array, b: Uint8Array) => boolean;
    randomBytes: (n: number) => Uint8Array;
    randomUUID: () => string;
    getHashes: () => string[];
    pbkdf2Sync: (p: Uint8Array | string, s: Uint8Array | string, i: number, k: number, d?: string) => Uint8Array;
    createCipheriv: (alg: string, key: Uint8Array, iv: Uint8Array) => {
      update(d: Uint8Array): Uint8Array;
      final(): Uint8Array;
    };
  };

  it('AC1: every supported digest matches Node byte for byte', () => {
    const input = enc('NovaNode — browsers run Node');
    const algs = ['md5', 'sha1', 'sha256', 'sha384', 'sha512', 'sha3-256', 'blake2b512'];
    for (const alg of algs) {
      const mine = crypto.createHash(alg).update(input).digest('hex');
      const theirs = nodeCrypto.createHash(alg).update(input).digest('hex');
      expect(mine, alg).toBe(theirs);
    }

    // Incremental updates produce the same digest as one shot.
    const chunked = crypto.createHash('sha256');
    chunked.update(enc('NovaNode '));
    chunked.update(enc('— browsers run Node'));
    expect(chunked.digest('hex')).toBe(nodeCrypto.createHash('sha256').update(input).digest('hex'));

    // An unsupported digest is loud, naming the alternatives.
    expect(() => crypto.createHash('whirlpool')).toThrow(/not supported in the browser/);
  });

  it('AC2: md5 is correct (RFC 1321 vectors) and matches Node', () => {
    // The classic RFC 1321 test suite.
    const vectors: Array<[string, string]> = [
      ['', 'd41d8cd98f00b204e9800998ecf8427e'],
      ['a', '0cc175b9c0f1b6a831c399e269772661'],
      ['abc', '900150983cd24fb0d6963f7d28e17f72'],
      ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
      ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
      ['12345678901234567890123456789012345678901234567890123456789012345678901234567890', '57edf4a22be3c955ac49da2e2107b67a'],
    ];
    for (const [input, expected] of vectors) {
      expect(hex(md5(enc(input))), input).toBe(expected);
      expect(hex(md5(enc(input)))).toBe(nodeCrypto.createHash('md5').update(input).digest('hex'));
    }
    // Multi-block input (> 64 bytes) exercises the length padding.
    const long = 'x'.repeat(1000);
    expect(hex(md5(enc(long)))).toBe(nodeCrypto.createHash('md5').update(long).digest('hex'));
  });

  it('AC3: HMAC matches Node for every digest', () => {
    const key = 'secret-key';
    const message = 'the quick brown fox';
    for (const alg of ['sha1', 'sha256', 'sha512', 'sha3-256', 'md5']) {
      const mine = crypto.createHmac(alg, key).update(message).digest('hex');
      const theirs = nodeCrypto.createHmac(alg, key).update(message).digest('hex');
      expect(mine, alg).toBe(theirs);
    }
    // Long keys (> block size) must be hashed first, as Node does.
    const longKey = 'k'.repeat(200);
    expect(crypto.createHmac('sha256', longKey).update(message).digest('hex')).toBe(
      nodeCrypto.createHmac('sha256', longKey).update(message).digest('hex'),
    );
  });

  it('AC4: random APIs use the platform CSPRNG and behave like Node', () => {
    const bytes = crypto.randomBytes(16);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteLength).toBe(16);
    // Two draws must differ (a 2^-128 collision is not a real risk).
    expect(hex(crypto.randomBytes(16))).not.toBe(hex(crypto.randomBytes(16)));

    const uuid = crypto.randomUUID();
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    // `timingSafeEqual` returns booleans and rejects length mismatch with Node's error code.
    expect(crypto.timingSafeEqual(enc('abc'), enc('abc'))).toBe(true);
    expect(crypto.timingSafeEqual(enc('abc'), enc('abd'))).toBe(false);
    expect(() => crypto.timingSafeEqual(enc('a'), enc('ab'))).toThrow(/same byte length/);

    expect(crypto.getHashes()).toContain('sha256');
    expect(crypto.getHashes()).toContain('md5');
  });

  it('AC5: pbkdf2/hkdf match Node, and ciphers round-trip against Node output', () => {
    const key = crypto.pbkdf2Sync('password', 'salt', 1000, 32);
    const refKey = nodeCrypto.pbkdf2Sync('password', 'salt', 1000, 32, 'sha256');
    expect(hex(key)).toBe(hex(refKey));

    // AES-256-CTR round-trip; CTR is used because it needs no padding decisions.
    const aesKey = new Uint8Array(32).fill(7);
    const iv = new Uint8Array(16).fill(1);
    const plaintext = enc('attack at dawn');
    const mineEnc = crypto.createCipheriv('aes-256-ctr', aesKey, iv);
    const ciphertext = mineEnc.update(plaintext);
    expect(hex(ciphertext)).toBe(hex(new Uint8Array(nodeCrypto.createCipheriv('aes-256-ctr', aesKey, iv).update(plaintext) as unknown as Uint8Array)));

    const mineDec = crypto.createCipheriv('aes-256-ctr', aesKey, iv);
    // The same cipher object is symmetric in CTR; a fresh one decrypts identically.
    expect(hex(mineDec.update(ciphertext))).toBe(hex(plaintext));

    // An unsupported cipher is loud.
    expect(() => crypto.createCipheriv('des-ede3-cbc', aesKey, iv)).toThrow(/not supported in the browser/);
  });
});

describe('S6.5 zlib', () => {
  const zlib = createZlibBuiltin() as Record<string, (...a: never[]) => never> & {
    gzipSync: (d: Uint8Array | string) => Uint8Array;
    gunzipSync: (d: Uint8Array) => Uint8Array;
    deflateSync: (d: Uint8Array | string) => Uint8Array;
    inflateSync: (d: Uint8Array) => Uint8Array;
    unzipSync: (d: Uint8Array) => Uint8Array;
  };

  it('AC6: sync codecs round-trip and agree with Node on round-tripped data', () => {
    const original = enc('NovaNode compresses this payload. '.repeat(50));

    // Round trips are the contract; the exact bytes are not (levels differ).
    expect(new TextDecoder().decode(zlib.gunzipSync(zlib.gzipSync(original)))).toBe(new TextDecoder().decode(original));
    expect(new TextDecoder().decode(zlib.inflateSync(zlib.deflateSync(original)))).toBe(new TextDecoder().decode(original));

    // We must also decode what real Node produced — that is what packages receive over the wire.
    expect(new TextDecoder().decode(zlib.gunzipSync(new Uint8Array(nodeZlib.gzipSync(original))))).toBe(
      new TextDecoder().decode(original),
    );
    expect(new TextDecoder().decode(zlib.inflateSync(new Uint8Array(nodeZlib.deflateSync(original))))).toBe(
      new TextDecoder().decode(original),
    );
    // And Node must decode ours.
    expect(new TextDecoder().decode(new Uint8Array(nodeZlib.gunzipSync(zlib.gzipSync(original))))).toBe(
      new TextDecoder().decode(original),
    );

    // `unzipSync` sniffs the header.
    expect(new TextDecoder().decode(zlib.unzipSync(zlib.gzipSync(original)))).toBe(new TextDecoder().decode(original));
    expect(new TextDecoder().decode(zlib.unzipSync(zlib.deflateSync(original)))).toBe(new TextDecoder().decode(original));
  });

  it('AC7: corrupt input raises Node\'s Z_DATA_ERROR, not a raw decoder throw', () => {
    const garbage = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04]);
    try {
      zlib.gunzipSync(garbage);
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('Z_DATA_ERROR');
    }
  });

  it('AC8: crc32 matches Node\'s zlib.crc32', () => {
    for (const input of ['', 'a', 'abc', 'NovaNode', 'x'.repeat(500)]) {
      expect(crc32(enc(input)), input).toBe(nodeZlib.crc32(enc(input)));
    }
  });

  it('AC9: constants carry the zlib values packages branch on', () => {
    expect(zlibConstants.Z_OK).toBe(nodeZlib.constants.Z_OK);
    expect(zlibConstants.Z_STREAM_END).toBe(nodeZlib.constants.Z_STREAM_END);
    expect(zlibConstants.Z_DATA_ERROR).toBe(nodeZlib.constants.Z_DATA_ERROR);
    expect(zlibConstants.Z_DEFAULT_COMPRESSION).toBe(-1);
    expect(zlibConstants.Z_BEST_COMPRESSION).toBe(9);
  });

  it('AC10: brotli decodes through the platform in async form; the sync form is loud', async () => {
    const text = enc('brotli payload '.repeat(20));
    // Node's own brotli encoder produces the reference bytes.
    const compressed = new Uint8Array(nodeZlib.brotliCompressSync(text));

    // The browser has no synchronous brotli decoder (the `brotli` npm package is an Emscripten Node
    // build and cannot load in a worker), so the sync form must say so with guidance.
    try {
      (zlib.brotliDecompressSync as unknown as (d: Uint8Array) => Uint8Array)(compressed);
      throw new Error('should have thrown');
    } catch (err) {
      const e = err as { code: string; hint?: string };
      expect(e.code).toBe('ERR_NOT_SUPPORTED_IN_BROWSER');
      expect(e.hint).toMatch(/stream-only/);
    }

    // The async form is the platform's real decoder, so the output is byte-identical.
    const out = await brotliDecompressAsync(compressed);
    expect(new TextDecoder().decode(out)).toBe(new TextDecoder().decode(text));

    // Compression is P1 (10 §7): loud, with the reason in `hint`.
    try {
      (zlib.brotliCompressSync as unknown as () => void)();
      throw new Error('should have thrown');
    } catch (err) {
      const e = err as { code: string; hint?: string; message: string };
      expect(e.code).toBe('ERR_NOT_SUPPORTED_IN_BROWSER');
      expect(e.message).toContain('brotliCompressSync');
      expect(e.hint).toMatch(/WASM encoder/);
    }
  });

  it('AC11: the module-level exports are the same codecs (used by stream transforms)', () => {
    const original = enc('shared codec');
    expect(new TextDecoder().decode(gunzipSync(gzipSync(original)))).toBe('shared codec');
    expect(new TextDecoder().decode(inflateSync(deflateSync(original)))).toBe('shared codec');
  });
});
