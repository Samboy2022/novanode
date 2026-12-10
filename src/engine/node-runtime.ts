/**
 * `runNode`: what a Process Worker does for `node …` (08 §10, 09 §6–§7, FR-5.7–FR-5.9).
 *
 * Parses the command line, installs Node timers on an {@link EventLoopTracker}, routes uncaught
 * exceptions / unhandled rejections to Node-style output (exit 1), runs preloads and the entry,
 * then exits when the loop is idle: `beforeExit` (may schedule more work) → `exit` → flush.
 * Unsettled top-level await at idle → warning and exit 13. `persistent` processes never auto-exit.
 */
import { NODE_EXEC_PATH, NODE_VERSION } from '../shared/constants';
import { utf8Decode } from '../shared/encoding';
import type { Logger } from '../shared/logger';
import type { FetchHook } from '../threading/worker-stdio';
import { BuiltinRegistry, registerCoreBuiltins } from './builtins';
import { EventLoopTracker, type LoopHandle, type NativeTimers } from './event-loop';
import { NODE_HELP, NodeCliError, parseNodeArgs } from './node-cli';
import { ScriptEngine, type EngineFs } from './script-engine';
import type { TsFallback } from './source-pipeline';
import { formatUncaught, installStackShims } from './stack-traces';
import type { TransformCache } from './transform-cache';

/** Minimal `process` surface the runtime drives (the worker's `process` object). */
export interface RuntimeProcess {
  argv: string[];
  execArgv?: string[];
  env: Record<string, string>;
  exitCode: number | undefined;
  mainModule?: unknown;
  cwd(): string;
  emit(event: string, ...args: unknown[]): boolean;
  on(event: string, fn: (...a: unknown[]) => void): unknown;
  once(event: string, fn: (...a: unknown[]) => void): unknown;
  listenerCount(event: string): number;
  stdin: {
    isTTY: boolean;
    ended?: boolean;
    on(event: string, fn: (...a: unknown[]) => void): unknown;
    listenerCount(event: string): number;
  };
}

/** What the worker provides to {@link runNode}. */
export interface NodeRuntimeHost {
  scope: Record<string, unknown>;
  proc: RuntimeProcess;
  fs: EngineFs;
  stdout(text: string): void;
  stderr(text: string): void;
  /** Flushes stdio and posts `exit` (no `exit` event; the runtime emits it). */
  finish(code: number): void;
  /** True for the internal signal `process.exit()` throws to stop guest code. */
  isExitSignal(err: unknown): boolean;
  nativeTimers: NativeTimers;
  fetchHook?: FetchHook;
  persistent?: boolean;
  cache?: TransformCache;
  tsFallback?: TsFallback;
  logger?: Logger;
  /** Called with the engine once created (diagnostics, crash reports). */
  onEngine?: (engine: ScriptEngine) => void;
  /**
   * Builtin registry to use (the worker supplies one with the Phase 6 polyfills registered).
   * When absent, only the Phase 5 core builtins are available — the engine must not import
   * `src/polyfills`, which would be a cycle (polyfills → engine/builtins).
   */
  builtins?: BuiltinRegistry;
}

/** Runs `node <args>` in this worker. Resolves once the entry ran (the loop keeps going). */
export async function runNode(host: NodeRuntimeHost, args: readonly string[]): Promise<void> {
  const { proc, scope } = host;
  let inv;
  try {
    inv = parseNodeArgs(args, proc.env.NODE_OPTIONS);
  } catch (err) {
    if (!(err instanceof NodeCliError)) throw err;
    host.stderr(`${NODE_EXEC_PATH}: ${err.message}\n`);
    host.finish(9);
    return;
  }
  if (inv.mode === 'version' || inv.mode === 'help') {
    host.stdout(inv.mode === 'version' ? `${NODE_VERSION}\n` : NODE_HELP);
    host.finish(0);
    return;
  }

  let exited = false;
  let tlaPending = false;
  let exitGeneration = -1;
  /** Awaits the entry; while it is pending (top-level await) the loop may go idle → exit 13. */
  const settle = async (entry: Promise<unknown>): Promise<void> => {
    tlaPending = true;
    tracker.scheduleCheck();
    await entry;
  };

  const cwd = proc.cwd();
  const engine = new ScriptEngine({
    fs: host.fs,
    cwd: () => proc.cwd(),
    home: proc.env.HOME,
    builtins:
      host.builtins ??
      registerCoreBuiltins(new BuiltinRegistry(), { process: proc, cwd: () => proc.cwd(), global: scope, buffer: scope.Buffer }),
    cache: host.cache,
    tsFallback: host.tsFallback,
    conditions: inv.conditions,
    preserveSymlinks: inv.preserveSymlinks,
    logger: host.logger,
  });
  host.onEngine?.(engine);

  const exit = (code: number): void => {
    if (exited) return;
    try {
      proc.emit('exit', code);
    } catch {
      // an `exit` listener threw; Node still exits
    }
    exited = true;
    tracker.stop();
    host.finish(code);
  };

  const report = (err: unknown, fromPromise: boolean): void => {
    host.stderr(
      formatUncaught(err, fromPromise, {
        lookup: (f) => engine.sourceOf(f),
        isGuestFile: (f) => !f.includes('__worker__') && (f.startsWith('/') || f.startsWith('file:') || f.startsWith('[eval')),
        line1Offset: (f) => engine.line1Offsets.get(f) ?? 0,
      }),
    );
  };

  const uncaught = (err: unknown, fromPromise = false, promise?: unknown): void => {
    if (exited || host.isExitSignal(err)) return;
    if (fromPromise && proc.listenerCount('unhandledRejection') > 0) {
      proc.emit('unhandledRejection', err, promise);
      return;
    }
    if (proc.listenerCount('uncaughtException') > 0) {
      try {
        proc.emit('uncaughtException', err, fromPromise ? 'unhandledRejection' : 'uncaughtException');
      } catch (err2) {
        if (host.isExitSignal(err2)) return;
        report(err2, false);
        exit(7);
      }
      return;
    }
    report(err, fromPromise);
    exit(1);
  };

  const tracker = new EventLoopTracker({
    timers: host.nativeTimers,
    onUncaught: (err) => uncaught(err),
    onIdle: () => {
      if (exited || host.persistent) return;
      if (tlaPending) {
        host.stderr(`Warning: Detected unsettled top-level await at ${engine.mainModule ? `file://${engine.mainModule.filename}` : '[eval1]'}\n\n\n`);
        exit(13);
        return;
      }
      const code = proc.exitCode ?? 0;
      if (exitGeneration === tracker.generation) {
        exit(proc.exitCode ?? code);
        return;
      }
      exitGeneration = tracker.generation;
      tracker.runCallback(() => {
        proc.emit('beforeExit', code);
      });
      tracker.scheduleCheck();
    },
  });

  // Globals and hooks (09 §6).
  tracker.install(scope);
  installStackShims();
  proc.execArgv = inv.execArgv;
  proc.once('exit', () => {
    exited = true;
    tracker.stop();
  });
  if (host.fetchHook) host.fetchHook.track = (p) => tracker.track(p);
  // Cache writes finish before a natural exit, else the worker is terminated mid-transaction.
  if (host.cache) host.cache.onWrite = (p) => void tracker.track(p);
  trackNativeAsync(scope, tracker);
  trackStdin(proc, tracker);
  const addListener = scope.addEventListener as ((t: string, fn: (e: unknown) => void) => void) | undefined;
  addListener?.call(scope, 'error', (e) => {
    const ev = e as ErrorEvent;
    ev.preventDefault?.();
    uncaught(ev.error ?? ev.message);
  });
  addListener?.call(scope, 'unhandledrejection', (e) => {
    const ev = e as PromiseRejectionEvent;
    ev.preventDefault?.();
    uncaught(ev.reason, true, ev.promise);
  });

  try {
    if (inv.requires.length > 0) {
      const req = engine.createRequire(`${cwd}/[preload]`);
      for (const r of inv.requires) req(r);
    }
    for (const m of inv.imports) await engine.dynamicImport(m, `${cwd}/[preload]`);
    switch (inv.mode) {
      case 'script':
        proc.argv = [NODE_EXEC_PATH, resolveMainPath(engine, cwd, inv.script!), ...inv.args];
        await tracker.track(engine.prefetchFor(inv.script!));
        await settle(engine.runMain(inv.script!));
        proc.mainModule = engine.mainModule;
        break;
      case 'eval':
        proc.argv = [NODE_EXEC_PATH, ...inv.args];
        await settle(engine.evalCode(inv.code!, inv.inputType, scope));
        break;
      case 'print': {
        proc.argv = [NODE_EXEC_PATH, ...inv.args];
        if (inv.inputType === 'module') throw new SyntaxError('--print cannot be used with ESM input');
        const result = await engine.evalCode(inv.code!, 'commonjs', scope);
        (scope.console as { log: (v: unknown) => void }).log(result);
        break;
      }
      default: {
        if (inv.mode === 'repl' && proc.stdin.isTTY) {
          host.stderr('novanode: the interactive Node.js REPL is not available yet; run a file or use node -e\n');
          exit(1);
          return;
        }
        proc.argv = [NODE_EXEC_PATH, ...inv.args];
        const code = await readAllStdin(proc);
        await settle(engine.evalCode(code, inv.inputType, scope));
      }
    }
  } catch (err) {
    uncaught(err);
    return;
  } finally {
    tlaPending = false;
  }
  tracker.scheduleCheck();
}

function resolveMainPath(engine: ScriptEngine, cwd: string, script: string): string {
  try {
    return engine.resolver.resolve(script.startsWith('/') ? script : `${cwd}/${script}`, cwd, 'require').id;
  } catch {
    return script.startsWith('/') ? script : `${cwd}/${script}`;
  }
}

const SUBTLE_METHODS = ['encrypt', 'decrypt', 'sign', 'verify', 'digest', 'generateKey', 'deriveKey', 'deriveBits', 'importKey', 'exportKey', 'wrapKey', 'unwrapKey'];
const WASM_METHODS = ['compile', 'instantiate', 'compileStreaming', 'instantiateStreaming'];

/**
 * Pending browser-native async work keeps the loop alive, as libuv work does in Node: wraps
 * `WebAssembly` compile/instantiate and `crypto.subtle` (09 §6; `fetch` goes through `FetchHook`).
 */
function trackNativeAsync(scope: Record<string, unknown>, tracker: EventLoopTracker): void {
  const wrap = (target: Record<string, unknown> | undefined, names: readonly string[]) => {
    if (!target) return;
    for (const name of names) {
      const original = target[name];
      if (typeof original !== 'function') continue;
      try {
        Object.defineProperty(target, name, {
          configurable: true,
          writable: true,
          value: (...a: unknown[]) => tracker.track(Promise.resolve((original as (...x: unknown[]) => unknown).apply(target, a))),
        });
      } catch {
        // non-configurable in this engine: leave it untracked
      }
    }
  };
  wrap(scope.WebAssembly as Record<string, unknown> | undefined, WASM_METHODS);
  wrap((scope.crypto as { subtle?: Record<string, unknown> } | undefined)?.subtle, SUBTLE_METHODS);
}

/** `process.stdin` with a `data`/`readable` listener keeps the loop alive until `end` (09 §6). */
function trackStdin(proc: RuntimeProcess, tracker: EventLoopTracker): void {
  const stdin = proc.stdin;
  let handle: LoopHandle | null = null;
  const on = stdin.on.bind(stdin);
  const watch = (event: string) => {
    if ((event === 'data' || event === 'readable') && !handle && !stdin.ended) handle = tracker.handle();
  };
  stdin.on = (event: string, fn: (...a: unknown[]) => void) => {
    watch(event);
    return on(event, fn);
  };
  on('end', () => {
    handle?.close();
    handle = null;
  });
}

function readAllStdin(proc: RuntimeProcess): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Uint8Array[] = [];
    if (proc.stdin.ended) {
      resolve('');
      return;
    }
    proc.stdin.on('data', (c) => chunks.push(c as Uint8Array));
    proc.stdin.on('end', () => {
      let len = 0;
      for (const c of chunks) len += c.byteLength;
      const all = new Uint8Array(len);
      let at = 0;
      for (const c of chunks) {
        all.set(c, at);
        at += c.byteLength;
      }
      resolve(utf8Decode(all));
    });
  });
}
