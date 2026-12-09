/**
 * Command resolution and default process environment (08 §1, §3, P4.T2.3, P4.T2.4).
 *
 * `resolveCommand` order (08 §3):
 *   1. Shell builtins (only when the shell is the caller)
 *   2. Absolute or relative path (containing `/`), following symlinks and reading `#!` shebangs
 *   3. Runtime tools: `node`, `npm`, `npx`, `sh` / `bash`
 *   4. `PATH` search for `.bin` shims and executables
 *   5. `null` → caller exits 127 with `sh: <cmd>: command not found`
 */
import { utf8Decode } from '../shared/encoding';
import { posix } from '../shared/path';
import type { ExecTarget } from '../shared/protocol';
import type { MemoryVolume } from '../vfs/memory-volume';

/**
 * Default environment variables for every process (08 §1).
 * `NODE_ENV` is intentionally unset; host secrets are never copied here (16 §1).
 */
export const DEFAULT_PROCESS_ENV: Readonly<Record<string, string>> = Object.freeze({
  HOME: '/home/user',
  PATH: '/project/node_modules/.bin:/usr/local/bin:/usr/bin:/bin',
  SHELL: '/bin/sh',
  TERM: 'xterm-256color',
  USER: 'user',
  NOVANODE: '1',
});

/** Canonical shell builtins (02 FR-10.2, 14 §6); matched only when `isShellCaller` is true. */
export const SHELL_BUILTINS: ReadonlySet<string> = new Set([
  'cd',
  'pwd',
  'echo',
  'printf',
  'export',
  'unset',
  'env',
  'set',
  'alias',
  'unalias',
  'which',
  'type',
  'true',
  'false',
  'exit',
  'source',
  '.',
  'history',
  'clear',
  'jobs',
  'fg',
  'bg',
  'kill',
  'read',
  'test',
  '[',
  'sleep',
]);

const BUILTIN_SHIM_PATHS: Readonly<Record<string, ExecTarget>> = {
  '/usr/local/bin/node': { kind: 'node', entry: 'node' },
  '/usr/local/bin/npm': { kind: 'bin', entry: 'npm' },
  '/usr/local/bin/npx': { kind: 'bin', entry: 'npx' },
  '/usr/local/bin/sh': { kind: 'shell', entry: 'sh' },
  '/bin/sh': { kind: 'shell', entry: 'sh' },
  '/bin/bash': { kind: 'shell', entry: 'bash' },
};

/** Builds a process's `env`: parent/base env inherited first, then explicit overrides (08 §1). */
export function buildProcessEnv(
  baseEnv: Readonly<Record<string, string>>,
  parentEnv?: Readonly<Record<string, string>>,
  overrides?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = { ...DEFAULT_PROCESS_ENV, ...baseEnv };
  if (parentEnv) Object.assign(out, parentEnv);
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v !== undefined) out[k] = String(v);
    }
  }
  return out;
}

/** Options for {@link resolveCommand}. */
export interface ResolveCommandOptions {
  cwd: string;
  env: Readonly<Record<string, string>>;
  /** True only when `ShellInterpreter` is resolving a simple command (08 §3). */
  isShellCaller?: boolean;
  /**
   * Builtin commands registered with the runtime and implemented in the worker (resolved for any
   * caller, before path lookup). Empty in production today; tests register their `__test-*` targets.
   */
  builtinCommands?: ReadonlySet<string>;
}

function inspectExecutableFile(volume: MemoryVolume, candidatePath: string, fromPathSearch: boolean): ExecTarget | null {
  const known = BUILTIN_SHIM_PATHS[candidatePath];
  if (known) return known;
  try {
    const stat = volume.stat(candidatePath, { follow: true });
    if (stat.kind !== 'file') return null;
    const realPath = volume.realpath(candidatePath);
    const knownReal = BUILTIN_SHIM_PATHS[realPath];
    if (knownReal) return knownReal;

    const head = utf8Decode(volume.readFile(realPath).subarray(0, 256));
    if (head.startsWith('#!')) {
      const lineEnd = head.indexOf('\n');
      const shebang = (lineEnd === -1 ? head : head.slice(0, lineEnd)).trim();
      if (/\bnode(\s|$)/.test(shebang)) {
        return { kind: fromPathSearch ? 'bin' : 'node', entry: realPath };
      }
      if (/\b(ba)?sh(\s|$)/.test(shebang)) {
        return { kind: 'shell', entry: realPath };
      }
    }
    if ((stat.mode & 0o111) !== 0 || /\.(m|c)?(js|ts)$/.test(realPath)) {
      return { kind: 'bin', entry: realPath };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolves `command` against `volume` following 08 §3. Returns `null` when the command does not
 * exist (the caller emits exit code 127 with `sh: <command>: command not found`).
 */
export function resolveCommand(
  volume: MemoryVolume,
  command: string,
  opts: ResolveCommandOptions,
): ExecTarget | null {
  if (!command) return null;

  // Registered worker builtins (tests inject `__test-*` here; nothing is hard-coded).
  if (opts.builtinCommands?.has(command)) {
    return { kind: 'builtin', entry: command };
  }

  // 1. Shell builtins (shell caller only).
  if (opts.isShellCaller && SHELL_BUILTINS.has(command)) {
    return { kind: 'builtin', entry: command };
  }

  // 2. Explicit path (`./foo`, `../bar`, `/abs/path`).
  if (command.includes('/')) {
    const resolved = posix.resolve(opts.cwd, command);
    return inspectExecutableFile(volume, resolved, false);
  }

  // 3. Core runtime binaries (`node`, `npm`, `npx`, `sh`, `bash`).
  if (command === 'node') return { kind: 'node', entry: 'node' };
  if (command === 'npm' || command === 'npx') return { kind: 'bin', entry: command };
  if (command === 'sh' || command === 'bash') return { kind: 'shell', entry: command };

  // 4. `PATH` search (e.g. `/project/node_modules/.bin/vite`).
  const pathEnv = opts.env.PATH ?? DEFAULT_PROCESS_ENV.PATH!;
  for (const rawDir of pathEnv.split(':')) {
    if (!rawDir) continue;
    const dir = posix.resolve(opts.cwd, rawDir);
    const candidate = posix.join(dir, command);
    if (BUILTIN_SHIM_PATHS[candidate]) continue; // handled in step 3
    const hit = inspectExecutableFile(volume, candidate, true);
    if (hit) return hit;
  }

  return null;
}
