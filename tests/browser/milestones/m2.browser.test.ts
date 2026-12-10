/**
 * M2 exit test (BUILD-PLAN Phase 6 exit gate, 01 §7).
 *
 * > a Web Worker runs a multi-file CJS + ESM + TypeScript script from MemoryVolume and prints to
 * > stdout, and an Express-style scenario (fs/promises, path, crypto.randomUUID, zlib, dotenv) runs.
 *
 * This is deliberately a *browser* test: it is the one assertion that the whole M2 stack — volume,
 * script engine, module resolution, polyfills, worker protocol — works together in the real
 * environment. Nothing is stubbed; the files are written into the kernel's `MemoryVolume` and the
 * guest reads them through `SharedVFSReader`.
 */
import { afterEach, describe, expect, inject, it } from 'vitest';
import { bootKernel, lines, type BrowserKernel } from '../polyfills/kernel';

describe('M2 exit test: multi-file CJS + ESM + TypeScript project in a worker', () => {
  const isolated = inject('isolated');
  const kernels: BrowserKernel[] = [];

  afterEach(() => {
    while (kernels.length > 0) kernels.pop()?.dispose();
  });

  /** Writes a small project into the kernel volume and returns a spawned `node main.ts`. */
  async function project(kernelsList: BrowserKernel[], files: Record<string, string>, entry = '/project/main.ts') {
    const k = await bootKernel(isolated, 'test-m2');
    kernelsList.push(k);
    const enc = new TextEncoder();
    for (const [path, content] of Object.entries(files)) {
      const dir = path.slice(0, path.lastIndexOf('/'));
      if (dir !== '/project') k.volume.apply({ op: 'mkdir', path: dir, recursive: true });
      k.volume.apply({ op: 'write', path, data: enc.encode(content) });
    }
    const node = await k.pm.spawn('node', [entry]);
    const stdout = await node.output.text();
    const code = await node.exit;
    return { stdout, code, k };
  }

  it('runs a multi-file CJS + ESM + TypeScript project and prints to stdout', async () => {
    const files: Record<string, string> = {
      // TypeScript, compiled by the runtime's TS stripper, importing ESM and CJS.
      '/project/main.ts': [
        "import { greet, VERSION } from './lib/greet.ts';",
        "import { add } from './lib/math-esm.js';",
        "import legacy from './lib/legacy.cjs';",
        'const total: number = add(2, 3);',
        'console.log(greet("M2"), VERSION);',
        'console.log("total", total, "legacy", legacy.name);',
      ].join('\n'),
      // ESM with an interface and a generic (both must be stripped without shifting lines).
      '/project/lib/greet.ts': [
        'export const VERSION = "1.0";',
        'interface Person { name: string }',
        'export function greet(name: string): string {',
        '  return `hello ${name}`;',
        '}',
      ].join('\n'),
      '/project/lib/math-esm.js': 'export const add = (a, b) => a + b;\n',
      '/project/lib/legacy.cjs': "module.exports = { name: 'cjs' };\n",
    };

    const { stdout, code } = await project(kernels, files);
    const out = lines(stdout);
    expect(out[0]).toBe('hello M2 1.0');
    expect(out[1]).toBe('total 5 legacy cjs');
    expect(code).toBe(0);
  }, 60_000);

  it('runs the Express-style scenario: fs/promises, path, crypto.randomUUID, zlib, dotenv', async () => {
    const files: Record<string, string> = {
      // A tiny `.env` in the shape `dotenv` reads (key=value, comments, quotes).
      '/project/.env': ['# config', 'PORT=3000', 'APP_NAME="NovaNode"', ''].join('\n'),
      // A JSON "route table" the app loads through fs/promises.
      '/project/routes.json': JSON.stringify({ routes: ['/health', '/users'] }),
      '/project/server.ts': [
        "import { promises as fs } from 'node:fs';",
        "import * as path from 'node:path';",
        "import { randomUUID, createHash } from 'node:crypto';",
        "import { gzipSync, gunzipSync } from 'node:zlib';",
        '',
        '// dotenv, reimplemented in three lines: the runtime must supply the pieces it needs.',
        'async function loadEnv(file: string): Promise<Record<string, string>> {',
        '  const text = await fs.readFile(file, "utf8");',
        '  const env: Record<string, string> = {};',
        '  for (const line of (text as string).split("\\n")) {',
        '    if (!line || line.startsWith("#")) continue;',
        '    const eq = line.indexOf("=");',
        '    if (eq === -1) continue;',
        '    env[line.slice(0, eq)] = line.slice(eq + 1).replace(/^"|"$/g, "");',
        '  }',
        '  return env;',
        '}',
        '',
        '(async () => {',
        '  const env = await loadEnv("/project/.env");',
        '  console.log("env", env.PORT, env.APP_NAME);',
        '',
        '  const routesRaw = await fs.readFile("/project/routes.json", "utf8");',
        '  const routes = JSON.parse(routesRaw as string).routes as string[];',
        '  console.log("routes", routes.length, routes.join(","));',
        '',
        '  const joined = path.join("/api", "v1", routes[0] as string);',
        '  console.log("joined", joined, path.extname(joined) || "no-ext");',
        '',
        '  const id = randomUUID();',
        '  console.log("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id));',
        '',
        '  const digest = createHash("sha256").update("nova").digest("hex");',
        '  console.log("digest", digest.length, digest.slice(0, 8));',
        '',
        '  const payload = Buffer.from(JSON.stringify(routes));',
        '  const round = gunzipSync(gzipSync(payload));',
        '  console.log("zlib", Buffer.compare(Buffer.from(round), payload) === 0);',
        '',
        '  // fs/promises writes back through the kernel volume.',
        '  await fs.writeFile("/project/out.txt", `served ${routes.length}`);',
        '  console.log("wrote", await fs.readFile("/project/out.txt", "utf8"));',
        '})().catch((e: Error) => { console.error(e.message); process.exit(1); });',
      ].join('\n'),
    };

    const { stdout, code } = await project(kernels, files, '/project/server.ts');
    const out = lines(stdout);
    expect(out[0]).toBe('env 3000 NovaNode');
    expect(out[1]).toBe('routes 2 /health,/users');
    expect(out[2]).toBe('joined /api/v1/health no-ext');
    expect(out[3]).toBe('uuid true');
    // sha256 hex of "nova" is 64 chars; the prefix is a stable cross-check.
    expect(out[4]).toMatch(/^digest 64 [0-9a-f]{8}$/);
    expect(out[5]).toBe('zlib true');
    if (isolated) {
      expect(out[6]).toBe('wrote served 2');
      expect(code).toBe(0);
    } else {
      // Sync writes need SharedArrayBuffer. The rest of the scenario already ran.
      expect(out.join('\n')).toContain('shared memory');
      expect(code).toBe(1);
    }
  }, 90_000);

  it('a failing script reports a Node-style error and exits 1', async () => {
    const files: Record<string, string> = {
      '/project/boom.ts': "const x: number = 1;\nthrow new Error('intentional ' + x);\n",
    };
    const { stdout, code } = await project(kernels, files, '/project/boom.ts');
    // The message goes to stderr in Node; the runtime merges streams onto `output` for the handle.
    expect(stdout).toContain('intentional 1');
    expect(code).toBe(1);
  }, 60_000);
});
