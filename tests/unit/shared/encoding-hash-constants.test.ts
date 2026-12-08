import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as C from '../../../src/shared/constants';
import { base64Decode, base64Encode, utf8Decode, utf8Encode } from '../../../src/shared/encoding';
import { fnv1a32, fnv1a64, fnv1a64Reference, sha256Hex } from '../../../src/shared/hash';

const SAMPLES = ['', 'a', 'ab', 'abc', 'hello world', 'ünïcødé ✓ 🚀', '\u0000\u0001ÿ', 'x'.repeat(1000)];

describe('S1.4 encoding', () => {
  it('utf8 round-trips and matches Node Buffer', () => {
    for (const s of SAMPLES) {
      expect(Buffer.from(utf8Encode(s))).toEqual(Buffer.from(s, 'utf8'));
      expect(utf8Decode(utf8Encode(s))).toBe(s);
    }
    expect(utf8Decode(new Uint8Array([0xff, 0x61]))).toBe(Buffer.from([0xff, 0x61]).toString());
  });

  it('keeps or strips a BOM', () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    expect(utf8Decode(withBom, true)).toBe('a');
    expect(utf8Decode(withBom)).toBe('﻿a');
  });

  it('base64 matches Node for every length 0–64 and decodes base64url + whitespace', () => {
    const bytes = new Uint8Array(64).map((_, i) => (i * 37 + 11) & 0xff);
    for (let n = 0; n <= 64; n++) {
      const slice = bytes.subarray(0, n);
      const node = Buffer.from(slice).toString('base64');
      expect(base64Encode(slice)).toBe(node);
      expect(Buffer.from(base64Decode(node))).toEqual(Buffer.from(slice));
      expect(Buffer.from(base64Decode(Buffer.from(slice).toString('base64url')))).toEqual(Buffer.from(slice));
    }
    expect(utf8Decode(base64Decode('aGVs\nbG8g d29y bGQ='))).toBe('hello world');
  });
});

describe('S1.4 hashes', () => {
  it('fnv1a32 matches published test vectors', () => {
    expect(fnv1a32('')).toBe(0x811c9dc5);
    expect(fnv1a32('a')).toBe(0xe40c292c);
    expect(fnv1a32('foobar')).toBe(0xbf9cf968);
  });

  it('fnv1a64 matches published vectors and the BigInt reference', () => {
    expect(fnv1a64('')).toBe('cbf29ce484222325');
    expect(fnv1a64('a')).toBe('af63dc4c8601ec8c');
    expect(fnv1a64('foobar')).toBe('85944171f73967e8');
    for (const s of SAMPLES) expect(fnv1a64(s)).toBe(fnv1a64Reference(s));
    const random = new Uint8Array(4096).map((_, i) => (i * 7919) & 0xff);
    expect(fnv1a64(random)).toBe(fnv1a64Reference(random));
  });

  it('sha256Hex matches Node crypto', async () => {
    for (const s of SAMPLES) expect(await sha256Hex(s)).toBe(createHash('sha256').update(s).digest('hex'));
  });
});

describe('S1.4 constants', () => {
  it('match the specs', () => {
    expect(C.NODE_VERSION).toBe('v22.12.0');
    expect(C.NODE_VERSIONS).toEqual({ node: '22.12.0', v8: '12.4.254', uv: '1.49.0', modules: '127' });
    expect([C.NODE_PLATFORM, C.NODE_ARCH]).toEqual(['linux', 'x64']);
    expect(C.FIRST_PID).toBe(100);
    expect(C.MAX_PROCESSES).toBe(32);
    expect(C.MAX_PORTS).toBe(64);
    expect(C.MAX_FDS).toBe(1024);
    expect(C.DEFAULT_BUDGET_MB).toBe(512);
    expect(C.MAX_BUDGET_MB).toBe(2048);
    expect(C.MAX_BODY_BYTES).toBe(50 * 1024 * 1024);
    expect(C.CHUNK_BYTES).toBe(64 * 1024);
    expect(C.SLOT_COUNT * C.SLOT_BYTES).toBe(64 * 16384);
    expect(C.SLOT_PAYLOAD_BYTES).toBe(16352);
    expect(C.MAX_ENTRIES).toBe(65536);
  });

  it('SharedVFS layout v2 offsets add up (07 §3)', () => {
    const indexOffset = C.SHARED_VFS_HEADER_BYTES;
    const entriesOffset = indexOffset + C.SHARED_VFS_INDEX_SLOTS * 4;
    const dataOffset = entriesOffset + C.MAX_ENTRIES * C.ENTRY_BYTES;
    expect(indexOffset).toBe(64);
    expect(entriesOffset).toBe(524_352);
    expect(dataOffset).toBe(18_350_144);
    expect(dataOffset % 8).toBe(0);
    expect(36 + C.ENTRY_INLINE_PATH_BYTES).toBe(C.ENTRY_BYTES);
  });
});
