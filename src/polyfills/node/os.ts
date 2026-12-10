/**
 * `node:os` (10 §2, S6.3).
 *
 * The runtime reports `process.platform === 'linux'` and `arch === 'x64'` (FR-6.7), so `os` must
 * answer consistently with that or packages take contradictory branches. Values that can be real
 * are real (`cpus()` count from `hardwareConcurrency`, `totalmem()` from the memory budget); the
 * rest are the Linux-x64 answers Node would give.
 */
import type { PolyfillHost } from '../index';

/** `node:os` exports. */
export interface OsBuiltin {
  EOL: string;
  devNull: string;
  platform(): string;
  type(): string;
  arch(): string;
  release(): string;
  version(): string;
  machine(): string;
  hostname(): string;
  homedir(): string;
  tmpdir(): string;
  endianness(): 'LE' | 'BE';
  cpus(): Array<Record<string, unknown>>;
  availableParallelism(): number;
  totalmem(): number;
  freemem(): number;
  uptime(): number;
  loadavg(): number[];
  networkInterfaces(): Record<string, Array<Record<string, unknown>>>;
  userInfo(): Record<string, unknown>;
  constants: Record<string, number>;
  getPriority(): number;
  setPriority(priority: number): void;
  [key: string]: unknown;
}

/** What `os` needs: the memory budget and the scope (for `hardwareConcurrency`). */
export interface OsHost extends PolyfillHost {
  /** Configured memory budget in MiB (`os.totalmem`), 10 §2. */
  memoryBudgetMb?: number;
}

/**
 * Builds `node:os`.
 *
 * `totalmem`/`freemem` are the runtime's memory budget rather than host RAM: guest code asking how
 * much memory the "machine" has must get an answer that the VFS budget can actually honour, or
 * packages that size buffers from `totalmem()` will `ENOSPC` immediately.
 */
export function createOsBuiltin(host: OsHost): OsBuiltin {
  const cores = (): number => {
    const n = (host.scope.navigator as { hardwareConcurrency?: number } | undefined)?.hardwareConcurrency;
    return typeof n === 'number' && n > 0 ? n : 4;
  };
  const budgetBytes = (): number => (host.memoryBudgetMb ?? 512) * 1024 * 1024;
  const cpus = (): Array<Record<string, unknown>> =>
    Array.from({ length: cores() }, () => ({
      model: 'NovaNode Virtual CPU',
      speed: 2400,
      times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 },
    }));

  return {
    EOL: '\n',
    devNull: '/dev/null',
    platform: () => 'linux',
    type: () => 'Linux',
    arch: () => 'x64',
    release: () => '6.8.0-novanode',
    version: () => '#1 SMP NovaNode',
    machine: () => 'x86_64',
    hostname: () => 'novanode',
    homedir: () => '/home/user',
    tmpdir: () => '/tmp',
    endianness: () => 'LE',
    cpus,
    availableParallelism: cores,
    totalmem: budgetBytes,
    // The FS budget is the memory the guest can actually consume, so report it as both.
    freemem: budgetBytes,
    uptime: () => performance.now() / 1000,
    loadavg: () => [0, 0, 0],
    networkInterfaces: () => ({
      lo: [
        { address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' },
      ],
    }),
    userInfo: () => ({
      uid: 1000,
      gid: 1000,
      username: 'user',
      homedir: '/home/user',
      shell: '/bin/sh',
    }),
    constants: {
      // From uv/include/uv.h, as Node exposes them.
      UV_UDP_REUSEADDR: 4,
      SIGABRT: 6,
      SIGALRM: 14,
      SIGBUS: 7,
      SIGCHLD: 17,
      SIGCONT: 18,
      SIGFPE: 8,
      SIGHUP: 1,
      SIGILL: 4,
      SIGINT: 2,
      SIGKILL: 9,
      SIGPIPE: 13,
      SIGQUIT: 3,
      SIGSEGV: 11,
      SIGSTOP: 19,
      SIGTERM: 15,
      SIGTSTP: 20,
      SIGTTIN: 21,
      SIGTTOU: 22,
      SIGUSR1: 10,
      SIGUSR2: 12,
      SIGWINCH: 28,
      SIGVTALRM: 26,
      SIGPROF: 27,
      SIGSYS: 31,
      SIGTRAP: 5,
      SIGURG: 23,
      SIGXCPU: 24,
      SIGXFSZ: 25,
    },
    // There is no OS scheduler to talk to; the process is always "normal priority".
    getPriority: () => 0,
    setPriority: () => undefined,
  };
}
