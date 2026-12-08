// @ts-check
/**
 * `nn-isolation` Vite plugin (06 §5, 16 §4, S1.2): the HTTP headers that make the host page
 * cross-origin isolated (so SharedArrayBuffer + Atomics.wait exist) and let the preview origin
 * be embedded by it.
 *
 * host:    COOP same-origin · COEP credentialless · CORP same-origin
 *          /__worker__.js additionally gets the worker CSP with 'unsafe-eval' (16 §4 note)
 * preview: COEP credentialless · CORP cross-origin
 *          /__runtime_sw__.js and /__nn_relay__.html: Cache-Control no-cache, Service-Worker-Allowed /
 */

/** @typedef {'host' | 'preview'} Origin */

export const WORKER_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:; connect-src *";

/** Paths on the preview origin that must never be cached (16 T11). */
export const PREVIEW_NO_CACHE = ['/__runtime_sw__.js', '/__nn_relay__.html'];

/**
 * Headers for one request path.
 * @param {Origin} origin
 * @param {string} pathname
 * @param {{ allowOrigins?: string[], requestOrigin?: string }} [opts]
 * @returns {Record<string, string>}
 */
export function isolationHeaders(origin, pathname, opts = {}) {
  /** @type {Record<string, string>} */
  const h = {};
  if (origin === 'host') {
    h['Cross-Origin-Opener-Policy'] = 'same-origin';
    h['Cross-Origin-Embedder-Policy'] = 'credentialless';
    h['Cross-Origin-Resource-Policy'] = 'same-origin';
    if (pathname === '/__worker__.js') h['Content-Security-Policy'] = WORKER_CSP;
    return h;
  }
  h['Cross-Origin-Embedder-Policy'] = 'credentialless';
  h['Cross-Origin-Resource-Policy'] = 'cross-origin';
  if (PREVIEW_NO_CACHE.includes(pathname)) {
    h['Cache-Control'] = 'no-cache';
    h['Service-Worker-Allowed'] = '/';
    // Dev only: let the host page read the artifacts' build hash (M0 exit test page).
    const o = opts.requestOrigin;
    if (o && opts.allowOrigins?.includes(o)) {
      h['Access-Control-Allow-Origin'] = o;
      h['Vary'] = 'Origin';
    }
  }
  return h;
}

/**
 * @param {Origin} origin
 * @param {{ allowOrigins?: string[] }} [opts]
 * @returns {import('vite').Plugin}
 */
export function nnIsolation(origin, opts = {}) {
  return {
    name: 'nn-isolation',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = new URL(req.url ?? '/', 'https://x').pathname;
        const requestOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        const headers = isolationHeaders(origin, pathname, { ...opts, requestOrigin });
        // Static middlewares (sirv) may set Cache-Control later; re-apply ours just before the head is sent.
        const writeHead = res.writeHead.bind(res);
        /** @type {any} */ (res).writeHead = (/** @type {any[]} */ ...args) => {
          for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
          return /** @type {any} */ (writeHead)(...args);
        };
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        next();
      });
    },
  };
}
