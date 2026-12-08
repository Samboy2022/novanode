# 10 — Node.js Core Polyfills (Technical Spec)

Covers every built-in module the runtime provides inside Process Workers: what backs it, what must behave exactly
like Node, and what is deliberately unsupported.
Files: `src/polyfills/node/*`, `src/polyfills/packages/*`, registry in `src/polyfills/index.ts`.

---

## 1. Rules for every polyfill

1. **Lazy:** the registry maps name → factory; nothing is instantiated until first `require`. P0 boot modules (`process`, `buffer`, `events`, `timers`, `path`, `fs`) are pre-instantiated during worker warm-up.
2. **Same shape as Node:** same exports, same function `length`s where packages check them, same error `code`s, same event names, `util.inspect.custom` support.
3. **Reuse proven code (MIT/BSD) where it exists**, vendored and pinned under `src/polyfills/vendor/` with licence headers: Node's own `lib/path.js` posix part, `events`, `buffer` (feross v6), `readable-stream` v4 (Node's streams for userland), `string_decoder`, `punycode`, `querystring`, `node-inspect-extracted` for `util.inspect`, `semver` subset.
4. **Unsupported = loud:** throw `ERR_NOT_SUPPORTED_IN_BROWSER` naming the API (`net.connect to a remote host`), never silently no-op — except documented harmless stubs (e.g. `process.setuid`).
5. `node:` and bare names resolve to the same instance. `require('fs') === require('node:fs')`.
6. Every polyfill has a unit test file mirroring Node's test names where ported.

## 2. Module matrix

| Module | Pri | Backed by | Notes / gaps |
|---|---|---|---|
| `process` | P0 | own | see §3 |
| `buffer` | P0 | vendored `buffer` v6 + Node extras | `Buffer.poolSize`, `transcode` (utf8/latin1/ucs2 only), `Blob`, `File`, `atob/btoa` |
| `events` | P0 | vendored Node `events` | `captureRejections`, `once`, `on` async iterator, `EventTarget`/`Event` from browser |
| `path` | P0 | Node `lib/path.js` posix | `path.win32` included for packages that use it explicitly |
| `fs`, `fs/promises` | P0 | WorkerVFS | see §4 |
| `stream`, `stream/promises`, `stream/web` | P0 | `readable-stream` v4; `stream/web` = browser Web Streams | `Readable.fromWeb/toWeb`, `pipeline`, `finished`, `compose` |
| `string_decoder` | P0 | vendored | |
| `timers`, `timers/promises` | P0 | own over `setTimeout` + `MessageChannel` | returns `Timeout` objects with `ref/unref/hasRef/refresh/[Symbol.toPrimitive]` |
| `util` | P0 | own + `node-inspect-extracted` | `promisify`, `callbackify`, `inspect`, `format`, `types`, `deprecate`, `inherits`, `parseArgs`, `styleText`, `TextEncoder/Decoder`, `isDeepStrictEqual` |
| `url` | P0 | browser `URL` + legacy `url.parse` port | `fileURLToPath`, `pathToFileURL`, `domainToASCII` |
| `querystring` | P0 | vendored | |
| `assert`, `assert/strict` | P0 | port of Node assert | `AssertionError` diff output simplified |
| `os` | P0 | own | `platform()='linux'`, `cpus()` = `navigator.hardwareConcurrency` × fake model, `totalmem()` = `memoryBudgetMb`, `homedir()=/home/user`, `tmpdir()=/tmp`, `EOL='\n'`, `networkInterfaces()` loopback only |
| `module` | P0 | ScriptEngine | `createRequire`, `builtinModules`, `isBuiltin`, `register` (no-op + warn), `findPackageJSON`, `Module._resolveFilename` / `_load` / `_extensions` hooks used by tools like `tsx` (supported) |
| `console` | P0 | own | writes to stdout/stderr frames; `Console` class |
| `tty` | P0 | own | `isatty(fd)` true for terminal processes; `WriteStream.getColorDepth()` = 24 |
| `http`, `https` | P0 | own over virtual ports | §5 |
| `net` | P0 | own over virtual ports | servers + loopback sockets only; remote `connect` → `ERR_NOT_SUPPORTED_IN_BROWSER` |
| `tls` | P2 | stub | `createServer` delegates to `net`; certificates ignored |
| `http2` | P2 | stub | throws `ERR_NOT_SUPPORTED_IN_BROWSER` |
| `dns`, `dns/promises` | P0 | own | `lookup('localhost')` → `127.0.0.1`; others → `ENOTFOUND` unless egress proxy resolves via DoH (P2) |
| `crypto` | P0 | `@noble/hashes`, `@noble/ciphers`, WebCrypto | §6 |
| `zlib` | P0 | `DecompressionStream`/`CompressionStream` (async), `pako` (sync), `brotli` decoder (sync) | brotli compress P1 via `brotli-wasm` |
| `child_process` | P1→P0 for Vite | ProcessManager | 08 §6 |
| `worker_threads` | P1 | ProcessManager | 08 §7 |
| `readline`, `readline/promises` | P1 | vendored Node readline | works with raw mode stdin |
| `perf_hooks` | P1 | `performance` | `monitorEventLoopDelay` approximated |
| `async_hooks` | P1 | own | `AsyncLocalStorage` via zone-less context propagation for promises (`AsyncContext` polyfill); `createHook` no-op |
| `vm` | P1 | `new Function` + Proxy context | `runInThisContext`, `runInNewContext`, `Script`, `isContext`; **not a security boundary** |
| `v8` | P2 | stub | `getHeapStatistics()` from `performance.memory` when present; `serialize/deserialize` via structured clone |
| `diagnostics_channel` | P1 | vendored | used by undici/fastify |
| `punycode` | P1 | vendored | |
| `constants` | P1 | own | fs/os constants |
| `sqlite` (`node:sqlite`) | P2 | `wa-sqlite` (OPFS VFS) | `DatabaseSync` sync API needs SyncChannel |
| `wasi` | P0 | own WASI host | 13 §4 |
| `inspector`, `cluster`, `dgram`, `repl` (beyond shell), `trace_events` | — | stub | throw `ERR_NOT_SUPPORTED_IN_BROWSER` |

**Package-level polyfills** (`src/polyfills/packages/`): `fsevents` (empty module that reports unsupported platform so chokidar uses `fs.watch`), `chokidar` v3/v4 shim only if real chokidar fails, `ws` (server side uses virtual WS bridge; client side uses browser `WebSocket` for remote URLs), `readdirp` (uses fs directly — normally real package works).

## 3. `process`

| Member | Value / behaviour |
|---|---|
| `argv` | `['/usr/local/bin/node', '/abs/script.js', ...args]`; `argv0 = 'node'`; `execPath='/usr/local/bin/node'` |
| `env` | Proxy over a plain object; values coerced to strings (Node semantics) |
| `version`, `versions` | `'v22.12.0'`; `versions = { node: '22.12.0', v8: '12.4.254', uv: '1.49.0', modules: '127', novanode: PKG_VERSION }` |
| `platform`, `arch` | `'linux'`, `'x64'` |
| `pid`, `ppid` | from ProcessRecord |
| `cwd()`, `chdir()` | per-process; `chdir` validates via VFS |
| `exit`, `exitCode`, `on('exit'\|'beforeExit'\|'uncaughtException'\|'unhandledRejection'\|'warning'\|SIGNALS)` | per 08 §10 |
| `nextTick` | microtask queue processed **before** promise microtasks (own queue drained via `queueMicrotask` trampoline at the start of each macrotask and after each nextTick batch) |
| `hrtime`, `hrtime.bigint`, `uptime` | from `performance.now()` + `timeOrigin` |
| `memoryUsage()` | estimates: `rss` = worker estimate, `heapUsed` from `performance.memory` if available |
| `stdin/stdout/stderr` | streams over stdio frames; `isTTY`, `columns`, `rows`, `setRawMode` |
| `emitWarning`, `umask`, `getuid()=1000`, `getgid()=1000`, `kill(pid, sig)` (via kernel), `binding` → throws | |
| `features`, `config`, `release` | plausible Node 22 values |
| `allowedNodeEnvironmentFlags`, `execArgv` | from spawn flags |

## 4. `fs` and `fs/promises`

- **Sync API** reads via SharedVFSReader (full mode) / snapshot (degraded); writes via SyncChannel `vfs-op`.
- **Callback API** = sync work scheduled on a microtask-free macrotask (`setImmediate`) to keep Node ordering (callbacks never fire synchronously).
- **Promise API** (`fs/promises`, `FileHandle`) uses async calls where useful (lazy files) else wraps sync.
- `Stats` and `BigIntStats` classes with `isFile()` etc.; `Dirent` with `parentPath`/`path`.
- Streams: `createReadStream` (64 KiB chunks, `start/end/highWaterMark`), `createWriteStream` (buffers and flushes via `vfs-op write` with `flag: 'a'`).
- Watching: `fs.watch` (kernel WatchRegistry → `fs-events`), `fs.watchFile`/`unwatchFile` (poll the SharedVFS entry mtime every `interval`, default 5007 ms like Node, but we allow 100 ms min).
- `fs.cp`/`cpSync` (recursive), `rm`, `mkdtemp`, `opendir`/`Dir` async iterator, `glob`/`globSync` (Node 22).
- `fs.constants` complete. `access` checks existence + `X_OK` mode bit.
- Special files: `/dev/null` (sink/empty), `/dev/urandom` (crypto random), `/dev/stdin|stdout|stderr`, `/proc/self/*` generated.
- Unsupported: `chown` (no-op success), `lchown`, `fchown` (no-op), `statfs` (fake values), `mkfifo` (`ENOSYS`).

## 5. `http` / `https` / `net`

### 5.1 Server side (the important part)
```ts
const server = http.createServer(handler);
server.listen(5173, () => {});  // → post server-listen {port}; kernel PortRegistry.claim(pid, port) → 'listening' event
```
- `IncomingMessage` (Readable) built from `http-request` (+ streamed `http-request-chunk`s). Props: `method`, `url`, `httpVersion '1.1'`, `headers` (lower-cased, joined), `rawHeaders`, `socket` (a fake `net.Socket` with `remoteAddress '127.0.0.1'`, `encrypted` for https).
- `ServerResponse` (Writable): `writeHead`, `setHeader`, `getHeader(s)`, `removeHeader`, `flushHeaders`, `write`, `end`, `statusCode`, `headersSent`, `writableEnded`, chunked streaming → `http-response-head` once, then `http-response-chunk`s (≤ 64 KiB), then `http-response-end`.
- `Upgrade` requests (WebSocket) → `server.emit('upgrade', req, socket, head)`; the fake socket is backed by the WS bridge so `ws`'s `handleUpgrade` works unchanged (11 §5).
- `server.address()` → `{ address: '::', family: 'IPv6', port }`. `close()` → `server-close`. `keepAliveTimeout` etc. accepted, ignored.
- `https.createServer(opts, handler)` behaves like http (TLS terminated by the browser; preview is https if host is).

### 5.2 Client side
- `http.request` / `http.get` / `fetch` to `localhost:<port>` or `127.0.0.1:<port>` → routed **internally** through the kernel to the owning process (no SW hop).
- Other hosts → browser `fetch` with the egress policy (FR-7.9): `mode: 'cors'`, no credentials; errors map to `ERR_EGRESS_CORS` with `hint`. Optional `egressProxy` prefix.
- `http.Agent` exists (keep-alive ignored). `undici`-based code works because global `fetch`, `Request`, `Response`, `Headers`, `FormData` are the browser's.

### 5.3 `net`
`net.createServer` → virtual port with `kind: 'net'`; loopback `net.connect(port, 'localhost')` → in-kernel duplex pipe. Used by tools that check if a port is free (`detect-port`, `get-port`): `listen` on a taken port emits `EADDRINUSE` correctly.

## 6. `crypto`

| API | Backing | Sync? |
|---|---|---|
| `createHash('md5'\|'sha1'\|'sha256'\|'sha384'\|'sha512'\|'sha3-256'\|'blake2b512')` | `@noble/hashes` (md5: small own impl) | ✅ |
| `createHmac` | `@noble/hashes/hmac` | ✅ |
| `randomBytes`, `randomFillSync`, `randomInt`, `randomUUID`, `getRandomValues` | `crypto.getRandomValues` | ✅ |
| `pbkdf2(Sync)`, `scrypt(Sync)`, `hkdf(Sync)` | `@noble/hashes` | ✅ |
| `createCipheriv/Decipheriv` (`aes-*-gcm`, `aes-*-cbc`, `aes-*-ctr`, `chacha20-poly1305`) | `@noble/ciphers` | ✅ |
| `generateKeyPair`, `sign`, `verify`, `createSign` (RSA/ECDSA/Ed25519) | WebCrypto (async) + `@noble/curves` for sync Ed25519/secp256k1 | P1 |
| `webcrypto`, `subtle` | browser `crypto` | async |
| `timingSafeEqual`, `getHashes`, `getCiphers`, `KeyObject` (basic) | own | ✅ |
| `createDiffieHellman`, X509 | — | `ERR_NOT_SUPPORTED_IN_BROWSER` |

## 7. `zlib`
Sync (`gzipSync`, `gunzipSync`, `deflateSync`, `inflateSync`, `deflateRawSync`, `inflateRawSync`, `unzipSync`, `brotliDecompressSync`) via `pako`/`brotli`. Streams (`createGzip`, `createGunzip`, …) as Transform streams wrapping native `CompressionStream` when the format is supported, else pako chunked API. `constants` complete. `crc32` (Node 22) implemented.

## 8. Globals installed in every process
`global`, `globalThis`, `process`, `Buffer`, `setImmediate`/`clearImmediate`, `queueMicrotask`, `structuredClone`,
`fetch` (egress-wrapped), `URL`, `URLSearchParams`, `TextEncoder/Decoder`, `AbortController`, `EventTarget`,
`WebSocket` (browser, for remote), `performance`, `navigator` (Node 21+ has a minimal `navigator`; we expose
`{ hardwareConcurrency, language, platform: 'linux', userAgent: 'Node.js/22' }` to avoid browser-detection
misfires). `window`, `document`, `self`, `importScripts`, `location` and `postMessage` are **not** visible to guest code, because Node has none of them and many packages use `typeof window !== 'undefined'` to decide they are in a browser.

> Implementation note: shadow browser-only globals by adding `window, document, importScripts, self, location, close, postMessage, onmessage` as **undefined parameters** of the module wrapper function. This hides them from guest code without deleting them from the worker (the runtime still needs `self.postMessage`).
