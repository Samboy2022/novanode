// @ts-check
/**
 * Generates `tests/fixtures/node-reference/resolution.json` from real Node 22 (09 §3.2, S5.1 AC1).
 *
 * Materialises `tests/fixtures/resolution/fixture-spec.mjs` into a temporary directory, resolves
 * every `'require'` case with `module.createRequire(parent).resolve(specifier)` and every
 * `'import'` case with real Node's `import.meta.resolve(specifier)` executed from a helper `.mjs`
 * module placed next to `parent`, then normalises paths relative to `/project`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RESOLUTION_CASES, RESOLUTION_FILES } from '../../tests/fixtures/resolution/fixture-spec.mjs';

/**
 * @param {string} rootReal
 * @param {string} fullPath
 */
function toProjectPath(rootReal, fullPath) {
  const norm = fullPath.split('\\').join('/');
  const rootNorm = rootReal.split('\\').join('/');
  if (norm === rootNorm) return '/project';
  if (norm.startsWith(`${rootNorm}/`)) return `/project${norm.slice(rootNorm.length)}`;
  return norm;
}

export function generate() {
  const rawTmp = mkdtempSync(join(tmpdir(), 'nn-res-gen-'));
  const root = realpathSync(rawTmp);
  try {
    for (const entry of RESOLUTION_FILES) {
      const target = join(root, entry.path.slice(1));
      mkdirSync(dirname(target), { recursive: true });
      if (entry.symlink !== undefined) {
        symlinkSync(entry.symlink, target);
      } else {
        writeFileSync(target, entry.content ?? '');
      }
    }

    /** @type {Array<Record<string, unknown>>} */
    const out = [];
    let probeIndex = 0;

    for (const c of RESOLUTION_CASES) {
      const parentFull = join(root, c.parent.slice(1));
      if (c.mode === 'require') {
        const req = createRequire(parentFull);
        try {
          const resolved = req.resolve(c.specifier);
          const id = isBuiltin(resolved)
            ? resolved.startsWith('node:')
              ? resolved
              : `node:${resolved}`
            : toProjectPath(root, resolved);
          out.push({ ...c, ok: true, id });
        } catch (e) {
          const err = /** @type {{ code?: string }} */ (e);
          out.push({ ...c, ok: false, errorCode: err.code ?? 'UNKNOWN' });
        }
      } else {
        const probeFile = join(dirname(parentFull), `__nn_probe_${probeIndex++}.mjs`);
        const code = [
          'import { fileURLToPath } from "node:url";',
          `const spec = ${JSON.stringify(c.specifier)};`,
          'try {',
          '  const u = import.meta.resolve(spec);',
          '  const id = u.startsWith("file:") ? fileURLToPath(u) : u;',
          '  process.stdout.write(JSON.stringify({ ok: true, id }));',
          '} catch (e) {',
          '  process.stdout.write(JSON.stringify({ ok: false, errorCode: e.code || "UNKNOWN" }));',
          '}',
        ].join('\n');
        writeFileSync(probeFile, code);
        try {
          const rawJson = execFileSync(process.execPath, [probeFile], { encoding: 'utf8' });
          const parsed = JSON.parse(rawJson);
          if (parsed.ok) {
            const id = parsed.id.startsWith('node:') ? parsed.id : toProjectPath(root, parsed.id);
            out.push({ ...c, ok: true, id });
          } else {
            out.push({ ...c, ok: false, errorCode: parsed.errorCode });
          }
        } finally {
          rmSync(probeFile, { force: true });
        }
      }
    }
    return out;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
