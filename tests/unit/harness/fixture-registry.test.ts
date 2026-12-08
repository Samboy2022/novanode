import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureRegistry } from '../../fixtures/registry/serve.mjs';

describe('S1.3 fixture registry', () => {
  let registry: { url: string; close: () => Promise<void> };
  let proxyLike: { url: string; close: () => Promise<void> };

  beforeAll(async () => {
    registry = await startFixtureRegistry();
    proxyLike = await startFixtureRegistry({ cors404: true });
  });
  afterAll(async () => {
    await registry.close();
    await proxyLike.close();
  });

  it('serves an abbreviated packument with tarball URLs pointing at itself', async () => {
    const res = await fetch(`${registry.url}/is-number`, { headers: { accept: 'application/vnd.npm.install-v1+json' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const body = (await res.json()) as { name: string; versions: Record<string, { dist: { tarball: string } }> };
    expect(body.name).toBe('is-number');
    expect(body.versions['7.0.0']?.dist.tarball).toBe(`${registry.url}/-/tarballs/is-number-7.0.0.tgz`);
  });

  it('serves tarballs whose sha512 matches the captured integrity', async () => {
    const meta = (await (await fetch(`${registry.url}/is-number`)).json()) as {
      versions: Record<string, { dist: { tarball: string; integrity: string } }>;
    };
    const dist = meta.versions['7.0.0']!.dist;
    const bytes = new Uint8Array(await (await fetch(dist.tarball)).arrayBuffer());
    const sri = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    expect(sri).toBe(dist.integrity);
  });

  it('mimics npm: 404 without CORS headers (02 §1 #6)', async () => {
    const res = await fetch(`${registry.url}/this-does-not-exist-xyz`);
    expect(res.status).toBe(404);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('proxy mode: 404 with CORS headers (06 §7)', async () => {
    const res = await fetch(`${proxyLike.url}/this-does-not-exist-xyz`);
    expect(res.status).toBe(404);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('rejects path traversal', async () => {
    const res = await fetch(`${registry.url}/-/tarballs/..%2f..%2fserve.mjs`);
    expect(res.status).toBe(404);
  });
});
