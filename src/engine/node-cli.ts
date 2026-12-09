/**
 * `node` command-line parsing (FR-5.9, P5.T7): `-e`, `-p`, `--input-type`, `--import`,
 * `--require`/`-r`, `--conditions`/`-C`, `--preserve-symlinks`, `-v`, `-h`, `--`, plus
 * `NODE_OPTIONS`. Unknown `--experimental-*`/`--no-*`/tuning flags are accepted and ignored
 * (they change nothing here); any other unknown option is an error, like Node.
 */

/** What `node …` should do. */
export interface NodeInvocation {
  mode: 'script' | 'eval' | 'print' | 'stdin' | 'version' | 'help' | 'repl';
  /** Script path (mode `script`). */
  script?: string;
  /** Code for `-e` / `-p`. */
  code?: string;
  inputType: 'commonjs' | 'module' | 'auto';
  requires: string[];
  imports: string[];
  conditions: string[];
  preserveSymlinks: boolean;
  /** Options before the script (`process.execArgv`). */
  execArgv: string[];
  /** Arguments after the script / code (`process.argv.slice(2)` for scripts). */
  args: string[];
}

/** Thrown for invalid command lines; printed as `node: <message>` with exit code 9. */
export class NodeCliError extends Error {
  readonly exitCode = 9;
}

const TAKES_VALUE = new Set(['-e', '--eval', '-p', '--print', '-r', '--require', '--import', '-C', '--conditions', '--input-type', '--loader', '--experimental-loader', '--title', '--stack-size', '--max-old-space-size', '--env-file', '--unhandled-rejections']);
const IGNORED = /^--(experimental-|no-|trace-|max-|stack-|enable-|disable-|title|env-file|unhandled-rejections|pending-deprecation|throw-deprecation|no-deprecation|abort-on|inspect|watch|harmony|use-strict|expose-gc|frozen-intrinsics|loader)/;

/** Splits `NODE_OPTIONS` respecting double quotes. */
export function splitNodeOptions(value: string | undefined): string[] {
  if (!value) return [];
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  for (const m of value.matchAll(re)) out.push(m[1] ?? m[2]!);
  return out;
}

/** Parses `node` arguments (without the `node` itself). */
export function parseNodeArgs(argv: readonly string[], nodeOptions?: string): NodeInvocation {
  const inv: NodeInvocation = {
    mode: 'repl',
    inputType: 'auto',
    requires: [],
    imports: [],
    conditions: [],
    preserveSymlinks: false,
    execArgv: [],
    args: [],
  };
  const apply = (list: readonly string[], fromEnv: boolean): number => {
    let i = 0;
    while (i < list.length) {
      const raw = list[i]!;
      if (raw === '--') return i + 1;
      if (!raw.startsWith('-') || raw === '-') return i;
      const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
      const flag = eq === -1 ? raw : raw.slice(0, eq);
      let value: string | undefined = eq === -1 ? undefined : raw.slice(eq + 1);
      const start = i;
      i++;
      if (TAKES_VALUE.has(flag) && value === undefined) {
        if (i >= list.length) throw new NodeCliError(`${flag} requires an argument`);
        value = list[i++];
      }
      if (!fromEnv) inv.execArgv.push(...list.slice(start, i));
      switch (flag) {
        case '-e':
        case '--eval':
          inv.mode = 'eval';
          inv.code = value!;
          break;
        case '-p':
        case '--print':
          inv.mode = 'print';
          inv.code = value!;
          break;
        case '-r':
        case '--require':
          inv.requires.push(value!);
          break;
        case '--import':
          inv.imports.push(value!);
          break;
        case '-C':
        case '--conditions':
          inv.conditions.push(value!);
          break;
        case '--input-type':
          if (value !== 'module' && value !== 'commonjs') throw new NodeCliError(`--input-type must be "module" or "commonjs"`);
          inv.inputType = value;
          break;
        case '--preserve-symlinks':
        case '--preserve-symlinks-main':
          inv.preserveSymlinks = true;
          break;
        case '-v':
        case '--version':
          inv.mode = 'version';
          break;
        case '-h':
        case '--help':
          inv.mode = 'help';
          break;
        case '-i':
        case '--interactive':
          inv.mode = 'repl';
          break;
        default:
          if (!IGNORED.test(flag) && !TAKES_VALUE.has(flag)) throw new NodeCliError(`bad option: ${raw}`);
      }
      if (inv.mode === 'eval' || inv.mode === 'print') {
        // Everything after the code is passed through to the program.
        if (!fromEnv) return i;
      }
    }
    return i;
  };
  apply(splitNodeOptions(nodeOptions), true);
  const rest = argv.slice(apply(argv, false));
  if (inv.mode === 'eval' || inv.mode === 'print') {
    inv.args = [...rest];
    return inv;
  }
  if (inv.mode === 'version' || inv.mode === 'help') return inv;
  if (rest.length > 0 && rest[0] !== '-') {
    inv.mode = 'script';
    inv.script = rest[0];
    inv.args = rest.slice(1);
  } else if (rest[0] === '-') {
    inv.mode = 'stdin';
    inv.args = rest.slice(1);
  }
  if (inv.inputType !== 'auto' && inv.mode === 'script') throw new NodeCliError('--input-type can only be used with string input via --eval, --print, or STDIN');
  return inv;
}

/** Short `node --help` text. */
export const NODE_HELP = `Usage: node [options] [ script.js ] [arguments]
       node -e "script" [arguments]

Options:
  -e, --eval script           evaluate script
  -p, --print script          evaluate script and print result
  -r, --require module        module to preload (CommonJS)
  --import module             ES module to preload
  -C, --conditions condition  additional user conditions for exports resolution
  --input-type type           "module" or "commonjs" for --eval / STDIN input
  --preserve-symlinks         keep symlink paths when resolving modules
  -v, --version               print Node.js version
  -h, --help                  print node command line options

NovaNode runs TypeScript (.ts, .mts, .cts, .tsx) directly.
`;
