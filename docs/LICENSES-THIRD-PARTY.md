# Third-party licences

Release gate 16 §6 requires every borrowed source to be recorded here with its licence.
Vendored packages are installed unmodified at the exact version shown (`package.json` pins them
with `--save-exact`); their `LICENSE` files ship inside `node_modules/<pkg>/LICENSE`.

## 1. Vendored Node-compatible sources (10 §1 rule 3, P6.T1)

| Package | Version | Licence | Copyright | Used by |
|---|---|---|---|---|
| `buffer` | 6.0.3 | MIT | Feross Aboukhadijeh, Romain Beauxis, Linus Unnebäck | `node:buffer` |
| `base64-js` | 1.5.1 | MIT | Jameson Little | `buffer` dependency |
| `ieee754` | 1.2.1 | BSD-3-Clause | Feross Aboukhadijeh | `buffer` dependency |
| `events` | 3.3.0 | MIT | Ivo Wetzel, Joyent Inc. and other Node contributors | `node:events`, `readable-stream` |
| `string_decoder` | 1.3.0 | MIT | Node.js contributors | `node:string_decoder`, `readable-stream` |
| `readable-stream` | 4.5.2 | MIT | Node.js contributors | `node:stream`, `node:stream/promises`, `node:stream/consumers` |
| `querystring-es3` | 0.2.1 | MIT | Irakli Gozalishvili, Node.js contributors | `node:querystring` |
| `punycode` | 2.3.1 | MIT | Mathias Bynens | `node:punycode`, `url.domainToASCII` |
| `node-inspect-extracted` | 3.3.6 | MIT | Node.js contributors | `util.inspect` |

`node-inspect-extracted` is the Node `util.inspect` implementation extracted for reuse; it is used
because matching Node's inspection output byte-for-byte is required by 10 §2 (`util.inspect.custom`)
and is not reasonable to reimplement.

## 2. Build and test-only dependencies

Development dependencies (`typescript`, `vitest`, `playwright`, `eslint`, `vite`, `size-limit`,
`tsx`, `@changesets/cli`) are not distributed in the published SDK or in `__worker__.js`. Their
licences are declared by their packages and need no entry here.

## 3. Runtime dependencies shipped in `__worker__.js`

| Package | Version | Licence | Purpose |
|---|---|---|---|
| `acorn`, `acorn-jsx`, `acorn-walk` | 8.19.0 / 5.3.2 / 8.3.5 | MIT | ESM/TS/JSX parsing |
| `resolve.exports` | 2.0.4 | MIT | `exports`/`imports` conditions |
| `semver` | 7.8.6 | ISC | version ranges |
| `pako` | 2.2.0 | MIT AND Zlib | sync zlib |
| `brotli` | 1.3.3 | MIT | sync brotli decode |
| `@noble/hashes` | 1.8.2 | MIT | hashes, HMAC, HKDF |
| `@noble/ciphers` | 1.3.0 | MIT | AES/ChaCha ciphers |
| `@noble/curves` | 1.9.7 | MIT | Ed25519 / secp256k1 |
| `fflate` | 0.8.4 | MIT | publish zip |
