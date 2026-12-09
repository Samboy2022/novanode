/**
 * `__test-*` builtin targets for Phase 4 process tests (BUILD-PLAN Phase 4 note). They stand in for
 * real programs until the ScriptEngine (Phase 5). Injected into test workers only: they are not
 * part of `__worker__.js`, and the production command resolver never resolves `__test-*`.
 */
import type { MessageSignal } from '../../src/shared/protocol';
import type { BuiltinTarget, BuiltinTargetContext } from '../../src/threading/worker-kernel';

async function run(entry: string, ctx: BuiltinTargetContext): Promise<void> {
  const { kernel: k, args, scope } = ctx;
  switch (entry) {
    case '__test-echo': {
      let code = 0;
      let words = args;
      if (args[0]?.startsWith('--exit=')) {
        code = Number(args[0].slice('--exit='.length)) || 0;
        words = args.slice(1);
      }
      if (words.length > 0 || code === 0) k.batcher.write('stdout', `${words.join(' ')}\n`);
      k.finishProcess(code);
      return;
    }
    case '__test-env': {
      const info = {
        pid: k.proc.pid,
        ppid: k.proc.ppid,
        cwd: k.proc.cwd(),
        env: k.proc.env,
        argv: k.proc.argv,
        isTTY: k.proc.stdout.isTTY,
        cols: k.proc.stdout.columns,
        rows: k.proc.stdout.rows,
        hasImportScripts: typeof scope.importScripts !== 'undefined',
      };
      k.batcher.write('stdout', `${JSON.stringify(info)}\n`);
      k.finishProcess(0);
      return;
    }
    case '__test-burst': {
      const count = Number(args[0] ?? 50);
      const size = Number(args[1] ?? 16);
      const chunk = new Uint8Array(size).fill(65); // 'A'
      for (let i = 0; i < count; i++) k.batcher.write('stdout', chunk);
      if (args[2] === 'hold') {
        await new Promise((r) => setTimeout(r, Number(args[3] ?? 20)));
      }
      k.finishProcess(0);
      return;
    }
    case '__test-cat': {
      await new Promise<void>((resolve) => {
        k.proc.stdin.on('data', (chunk) => k.batcher.write('stdout', chunk as Uint8Array));
        k.proc.stdin.once('end', () => resolve());
      });
      k.finishProcess(0);
      return;
    }
    case '__test-sleep': {
      const ms = Number(args[0] ?? 10_000);
      await new Promise<void>((resolve) => setTimeout(resolve, ms));
      k.finishProcess(0);
      return;
    }
    case '__test-signal': {
      const mode = args[0] ?? 'none';
      const sig = (args[1] ?? 'SIGINT') as MessageSignal;
      k.proc.stdout.on('resize', () => {
        k.batcher.write('stdout', `resize:${k.proc.stdout.columns}x${k.proc.stdout.rows}\n`);
        k.batcher.flush('stdout');
      });
      if (mode === 'handle') {
        k.proc.on(sig, () => {
          k.batcher.write('stdout', `handled:${sig}\n`);
          k.batcher.flush('stdout');
          if (args[2] === 'exit') k.finishProcess(0);
        });
      }
      k.batcher.write('stdout', 'ready\n');
      k.batcher.flush('stdout');
      await new Promise<void>((resolve) => {
        // Drain stdin: like a Node stream, `end` only follows once buffered data was read.
        k.proc.stdin.on('data', () => {});
        k.proc.stdin.once('end', () => resolve());
      });
      k.finishProcess(0);
      return;
    }
    case '__test-loop': {
      k.batcher.write('stdout', 'looping\n');
      k.batcher.flush('stdout');
      for (;;) {
        // Intentional infinite busy loop for S4.3 AC3 SIGINT → 3 s SIGKILL escalation test.
        if (k.hasExited) break;
      }
      return;
    }
    case '__test-sync': {
      k.batcher.write('stdout', 'blocking\n');
      k.batcher.flush('stdout');
      try {
        if (!k.syncClient) throw new Error('no SyncChannelClient');
        k.syncClient.call({ kind: 'spawn-sync', command: args[0] ?? 'sleep', args: args.slice(1), opts: {} });
        k.finishProcess(0);
      } catch (e) {
        const code = (e as { code?: string }).code ?? 'UNKNOWN';
        k.batcher.write('stdout', `interrupted:${code}\n`);
        k.finishProcess(130, 'SIGINT');
      }
      return;
    }
    case '__test-crash': {
      const logCount = Number(args[1] ?? 10);
      const mod = args[2] ?? '/project/crash-target.js';
      k.recentModules.push('/project/entry.js', mod);
      for (let i = 0; i < logCount; i++) {
        k.post({ type: 'log', pid: k.proc.pid, level: 'info', msg: `worker-log-${i}` });
      }
      if (args[0] === 'onerror') {
        setTimeout(() => {
          throw new Error(`uncaught worker crash in ${mod}`);
        }, 0);
        await new Promise(() => {}); // wait for uncaught ErrorEvent
      }
      throw new Error(`fatal crash in ${mod}`);
    }
    case '__test-spoof': {
      const fakePid = Number(args[0] ?? 9999);
      scope.postMessage({ type: 'stdout', pid: fakePid, data: new Uint8Array([120]) });
      await new Promise((r) => setTimeout(r, 5_000));
      k.finishProcess(0);
      return;
    }
    default:
      k.finishProcess(127);
  }

}

/** Every test target, keyed by command name. */
export const TEST_TARGETS: Readonly<Record<string, BuiltinTarget>> = Object.fromEntries(
  ['__test-echo', '__test-env', '__test-burst', '__test-cat', '__test-sleep', '__test-signal', '__test-loop', '__test-sync', '__test-crash', '__test-spoof'].map((name) => [name, (ctx: BuiltinTargetContext) => run(name, ctx)]),
);

/** Names for `ProcessManager({ builtinCommands })`. */
export const TEST_TARGET_NAMES: ReadonlySet<string> = new Set(Object.keys(TEST_TARGETS));
