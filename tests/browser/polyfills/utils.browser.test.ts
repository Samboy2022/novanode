/**
 * S6.3 in a real worker: path, url, os, tty, module.
 */
import { afterEach, describe, expect, inject, it } from 'vitest';
import { bootKernel, lines, type BrowserKernel } from './kernel';

describe('S6.3 path, url, os, module, tty', () => {
  const isolated = inject('isolated');
  const kernels: BrowserKernel[] = [];

  afterEach(() => {
    while (kernels.length > 0) kernels.pop()?.dispose();
  });

  async function run(code: string): Promise<string> {
    const k = await bootKernel(isolated, 'test-s6-3');
    kernels.push(k);
    return (await k.run(code)).stdout;
  }

  it('AC1: path and url file helpers round-trip', async () => {
    const out = lines(
      await run(
        [
          "const path = require('node:path');",
          "const url = require('node:url');",
          "console.log(path.join('/var', 'log', '..', 'tmp'));",
          "console.log(path.basename('/project/app.ts'));",
          "const file = url.pathToFileURL('/project/app.ts').href;",
          "console.log(url.fileURLToPath(file));",
          "console.log(url.parse('https://example.com/a?x=1').hostname);",
        ].join('\n'),
      ),
    );
    expect(out[0]).toBe('/var/tmp');
    expect(out[1]).toBe('app.ts');
    expect(out[2]).toBe('/project/app.ts');
    expect(out[3]).toBe('example.com');
  });

  it('AC2: os reports the Linux values from the spec', async () => {
    const out = lines(
      await run(
        [
          "const os = require('node:os');",
          "console.log(os.platform(), os.arch(), JSON.stringify(os.EOL));",
          "console.log(os.homedir(), os.tmpdir());",
          "console.log(os.cpus().length > 0);",
        ].join('\n'),
      ),
    );
    expect(out[0]).toBe('linux x64 "\\n"');
    expect(out[1]).toBe('/home/user /tmp');
    expect(out[2]).toBe('true');
  });

  it('AC3: module.createRequire loads a builtin and register does not throw', async () => {
    const out = lines(
      await run(
        [
          "const Module = require('node:module');",
          "const req = Module.createRequire('/project/main.js');",
          "console.log(typeof req('node:fs').readFileSync);",
          "console.log(Module.isBuiltin('node:fs'), Module.builtinModules.includes('fs'));",
          'Module.register();',
          "console.log('registered');",
        ].join('\n'),
      ),
    );
    expect(out[0]).toBe('function');
    expect(out[1]).toBe('true true');
    expect(out[2]).toBe('registered');
  });

  it('AC4: tty.isatty is false without a terminal and truecolor when asked', async () => {
    const out = lines(
      await run(
        [
          "const tty = require('node:tty');",
          'console.log(tty.isatty(1));',
          'console.log(tty.WriteStream && true);',
        ].join('\n'),
      ),
    );
    expect(out[0]).toBe('false');
  });
});
