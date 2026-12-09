/**
 * Transform pipeline (09 §4): `bytes → UTF-8 (BOM stripped) → [TS strip] → [JSX] → [ESM → runtime]`.
 * Each step is skipped when not needed; the result is cached in {@link TransformCache}.
 */
import type { Logger } from '../shared/logger';
import { posix } from '../shared/path';
import { DEFAULT_JSX, mightContainJsx, parseJsx, transformJsx, type JsxOptions } from './jsx';
import { looksLikeEsm, parseModule, parseScript, stripHashbang, transformCjs, transformEsm } from './module-transformer';
import { SOURCE_LOCATION, type SourceLocation } from './stack-traces';
import { TsStripError, stripTypeScript } from './strip-typescript';
import type { TransformCache } from './transform-cache';

/** `esbuild-wasm`-compatible fallback for TypeScript the stripper cannot handle (09 §4.2). */
export interface TsFallback {
  /** Synchronous transform (`loader: 'ts' | 'tsx'`, ESM output, inline source map). */
  transformSync(code: string, opts: { loader: 'ts' | 'tsx'; sourcefile: string }): string;
}

/** Final output for one module. */
export interface CompiledSource {
  format: 'cjs' | 'esm';
  /** Function body (ESM: generator body, see `module-transformer.ts`). */
  code: string;
  imports: string[];
  hasTLA: boolean;
  /** Characters the transform inserted before column 0 of line 1. */
  bodyOffset: number;
  /** TypeScript went through the esbuild fallback (09 §4.2 `usedFallback`). */
  usedFallback: boolean;
}

/** Options for {@link compileSource}. */
export interface PipelineOptions {
  cache?: TransformCache;
  tsFallback?: TsFallback;
  /** JSX settings for a file (tsconfig of its project). */
  jsxFor?: (filename: string) => JsxOptions;
  logger?: Logger;
}

const TS_EXT = new Set(['.ts', '.tsx', '.mts', '.cts']);

/** Converts an acorn / stripper error to a Node-style `SyntaxError` carrying its location. */
export function toSyntaxError(err: unknown, filename: string, source: string): SyntaxError {
  const e = err as { message?: string; loc?: { line: number; column: number }; pos?: number };
  let line = e.loc?.line;
  let column = e.loc?.column;
  if ((line === undefined || column === undefined) && typeof e.pos === 'number') {
    const before = source.slice(0, e.pos);
    line = before.split('\n').length;
    column = e.pos - (before.lastIndexOf('\n') + 1);
  }
  let message = String(e.message ?? err).replace(/ \(\d+:\d+\)$/, '');
  if (message === 'Unexpected token' && typeof e.pos === 'number' && source[e.pos]) message += ` '${source[e.pos]}'`;
  const out = new SyntaxError(message);
  out.stack = `SyntaxError: ${message}`;
  if (line !== undefined && column !== undefined) {
    const loc: SourceLocation = { file: filename, line, column };
    Object.defineProperty(out, SOURCE_LOCATION, { value: loc });
  }
  return out;
}

function stripTs(src: string, filename: string, opts: PipelineOptions): { code: string; usedFallback: boolean } {
  const ext = posix.extname(filename);
  const tsx = ext === '.tsx';
  try {
    const code = stripTypeScript(src, { jsx: tsx });
    // The stripper keeps positions, so a parse error here is reported at the right place.
    return { code, usedFallback: false };
  } catch (err) {
    if (!(err instanceof TsStripError)) throw err;
    if (opts.tsFallback) {
      opts.logger?.debug('TypeScript stripper fell back to esbuild', { filename, reason: err.message });
      return { code: opts.tsFallback.transformSync(src, { loader: tsx ? 'tsx' : 'ts', sourcefile: filename }), usedFallback: true };
    }
    const syntax = toSyntaxError({ message: `${err.message} (TypeScript feature needs the esbuild-wasm fallback, which is not loaded)`, pos: err.pos }, filename, src);
    throw syntax;
  }
}

function parsesWithoutJsx(src: string, esm: boolean): boolean {
  try {
    if (esm) parseModule(src);
    else parseScript(src);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs the pipeline for one file. `format` is the resolver's format; a CommonJS file with
 * module syntax switches to ESM (Node 22.12 detection, 09 §4.1).
 */
export function compileSource(
  filename: string,
  text: string,
  mtimeMs: number,
  requested: 'cjs' | 'esm',
  opts: PipelineOptions,
  detect = true,
): CompiledSource {
  const ext = posix.extname(filename);
  const isTs = TS_EXT.has(ext);
  const jsx = opts.jsxFor?.(filename) ?? DEFAULT_JSX;
  const flags = `${requested}${detect ? '+d' : ''}${isTs ? '+ts' : ''}+jsx:${jsx.runtime}:${jsx.importSource}:${jsx.factory}:${jsx.fragment}`;
  const cache = opts.cache;
  const key = cache?.key(filename, mtimeMs, text, flags);
  if (cache && key) {
    const hit = cache.get(key);
    if (hit !== undefined) return JSON.parse(hit) as CompiledSource;
  }
  if (cache) cache.stats.transforms++;

  let src = stripHashbang(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  let usedFallback = false;
  if (isTs) ({ code: src, usedFallback } = stripTs(src, filename, opts));

  let format = requested;
  const canDetect = detect && format === 'cjs' && ext !== '.cjs' && ext !== '.cts';
  const jsxExt = ext === '.jsx' || ext === '.tsx';
  if (jsxExt || (mightContainJsx(src) && !parsesWithoutJsx(src, format === 'esm') && !(canDetect && looksLikeEsm(src)))) {
    let module = format === 'esm';
    try {
      parseJsx(src, module);
    } catch (err) {
      if (module || !canDetect) throw toSyntaxError(err, filename, src);
      parseJsx(src, true); // throws the module-mode error if this is not ESM either
      module = true;
    }
    if (module && format === 'cjs') format = 'esm';
    try {
      src = transformJsx(src, module, jsx);
    } catch (err) {
      throw toSyntaxError(err, filename, src);
    }
  }
  if (canDetect && format === 'cjs' && looksLikeEsm(src)) {
    opts.logger?.debug('CommonJS file uses module syntax; running it as ESM', { filename });
    format = 'esm';
  }

  let out: CompiledSource;
  if (format === 'esm') {
    let program;
    try {
      program = parseModule(src);
    } catch (err) {
      throw toSyntaxError(err, filename, src);
    }
    const r = transformEsm(src, program);
    out = { format, code: r.code, imports: r.imports, hasTLA: r.hasTLA, bodyOffset: r.line1Offset, usedFallback };
  } else {
    if (isTs) {
      try {
        parseScript(src);
      } catch (err) {
        throw toSyntaxError(err, filename, src);
      }
    }
    out = { format, code: transformCjs(src).code, imports: [], hasTLA: false, bodyOffset: 0, usedFallback };
  }
  if (cache && key) cache.set(key, JSON.stringify(out));
  return out;
}
