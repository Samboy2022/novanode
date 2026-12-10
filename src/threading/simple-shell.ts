/**
 * The slice of `sh -c` that `child_process.exec` / `execSync` need before the real shell (Phase 9).
 *
 * `exec('node -p 1+1')` is specified as `spawn('sh', ['-c', script])` (08 §6). A full interpreter
 * (pipes, redirects, expansion, builtins) lands with the shell in Phase 9. Until then a single
 * simple command — words, single and double quotes, no operators — is enough for `node` to run,
 * and anything else is a loud `command not found` rather than a silent success.
 */

/** One simple command: the program and its arguments, quotes removed. */
export interface SimpleCommand {
  command: string;
  args: string[];
}

/**
 * Splits a shell script into words.
 *
 * Spaces separate words. Single quotes are literal. Double quotes group but do not expand
 * (`$` stays `$`) — expansion is the real shell's job. A trailing backslash escapes the next
 * character.
 */
export function splitShellWords(input: string): string[] {
  const words: string[] = [];
  let current = '';
  let quote: '"' | "'" | '' = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? '';
    if (quote === '') {
      if (ch === '\\' && i + 1 < input.length) {
        current += input[++i];
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\n') {
        if (current.length > 0) {
          words.push(current);
          current = '';
        }
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === quote) {
      quote = '';
      continue;
    }
    if (quote === '"' && ch === '\\' && i + 1 < input.length) {
      current += input[++i];
      continue;
    }
    current += ch;
  }
  if (current.length > 0) words.push(current);
  return words;
}

/** The first simple command of a `sh -c` script, or `null` when the script is empty. */
export function parseSimpleCommand(script: string): SimpleCommand | null {
  const words = splitShellWords(script);
  const command = words[0];
  if (command === undefined) return null;
  return { command, args: words.slice(1) };
}

/** Process surface `fork` needs: an emitter plus the IPC members Node hangs off `process`. */
export interface IpcProcess {
  emit(event: string, ...args: unknown[]): boolean;
  send?: (message: unknown, cb?: (err: Error | null) => void) => boolean;
  connected?: boolean;
  disconnect?: () => void;
}

/** Installs `process.send` / `message` / `disconnect` on the child side of a `fork` channel (08 §6). */
export function attachProcessIpc(proc: IpcProcess, port: MessagePort): void {
  port.start();
  proc.connected = true;
  proc.send = (message, cb) => {
    try {
      port.postMessage(message);
      cb?.(null);
      return true;
    } catch (err) {
      cb?.(err instanceof Error ? err : new Error(String(err)));
      return false;
    }
  };
  proc.disconnect = () => {
    if (!proc.connected) return;
    proc.connected = false;
    port.close();
    proc.emit('disconnect');
  };
  port.onmessage = (ev: MessageEvent) => proc.emit('message', ev.data);
}

/** What `sh -c` needs from the worker: where to write, how to exit, and how to run `node`. */
export interface SimpleShellHost {
  writeStderr(text: string): void;
  finish(code: number): void;
  runNode(args: string[], persistent: boolean): Promise<void>;
}

/**
 * Runs `sh -c <script>` as one simple command.
 * `node …` goes to the script engine; every other program is `command not found` until Phase 9.
 */
export async function runSimpleShell(args: string[], persistent: boolean, host: SimpleShellHost): Promise<void> {
  const flag = args.indexOf('-c');
  const script = flag === -1 ? undefined : args[flag + 1];
  if (script === undefined) {
    host.writeStderr('sh: -c: option requires an argument\n');
    host.finish(2);
    return;
  }
  const parsed = parseSimpleCommand(script);
  if (!parsed) {
    host.finish(0);
    return;
  }
  if (parsed.command === 'node') {
    await host.runNode(parsed.args, persistent);
    return;
  }
  host.writeStderr(`sh: ${parsed.command}: command not found\n`);
  host.finish(127);
}
