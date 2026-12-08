// @ts-check
/**
 * Generates the local HTTPS certificates for the two dev origins (06 §2, S1.2):
 *   host.localtest.me, preview.localtest.me, *.preview.localtest.me → .certs/dev.pem + dev-key.pem
 * `*.localtest.me` resolves to the loopback address publicly, so no /etc/hosts edits are needed.
 * Browsers trust the certs only after `mkcert -install` (one-time, asks for your password).
 * Playwright runs with `ignoreHTTPSErrors` so CI works without installing the CA.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const CERT_DIR = join(process.cwd(), '.certs');
export const CERT_FILE = join(CERT_DIR, 'dev.pem');
export const KEY_FILE = join(CERT_DIR, 'dev-key.pem');
const NAMES = ['host.localtest.me', 'preview.localtest.me', '*.preview.localtest.me'];

/** Creates the certs if missing. Throws with a hint if mkcert is not installed. */
export function ensureCerts() {
  if (existsSync(CERT_FILE) && existsSync(KEY_FILE)) return;
  mkdirSync(CERT_DIR, { recursive: true });
  try {
    execFileSync('mkcert', ['-cert-file', CERT_FILE, '-key-file', KEY_FILE, ...NAMES], { stdio: 'inherit' });
  } catch (err) {
    throw new Error(
      'Could not run mkcert. Install it (macOS: `brew install mkcert`, see specs/06 §1) and run `mkcert -install` once.',
      { cause: err },
    );
  }
}

const isMain = import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  ensureCerts();
  process.stdout.write(`[novanode] certificates in ${CERT_DIR}\n`);
}
