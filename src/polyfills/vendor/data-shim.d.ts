/**
 * Ambient declarations for the vendored compression libraries (10 §7, P6.T1.2).
 *
 * `pako` and `brotli` ship no typings, and `allowJs` is off, so the narrow surface `zlib.ts` uses is
 * declared here. Both are pinned in `docs/LICENSES-THIRD-PARTY.md`.
 */

declare module 'pako' {
  /** Options `pako` accepts for deflate/gzip (`-1` = default level). */
  interface PakoOptions {
    level?: number;
    windowBits?: number;
    memLevel?: number;
    strategy?: number;
    dictionary?: Uint8Array;
  }
  export function deflate(data: Uint8Array, opts?: PakoOptions): Uint8Array;
  export function deflateRaw(data: Uint8Array, opts?: PakoOptions): Uint8Array;
  export function gzip(data: Uint8Array, opts?: PakoOptions): Uint8Array;
  export function inflate(data: Uint8Array, opts?: PakoOptions): Uint8Array;
  export function inflateRaw(data: Uint8Array, opts?: PakoOptions): Uint8Array;
  export function ungzip(data: Uint8Array, opts?: PakoOptions): Uint8Array;
  export const constants: Record<string, number>;
}
