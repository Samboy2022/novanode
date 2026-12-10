/**
 * `Runtime` (05 §5.1, §6.1, S11.1): one kernel per tab.
 *
 * `boot` detects features, restores a volume, warms a worker pool, and — when a preview origin
 * is set — opens the relay iframe and attaches `RequestProxy`. `spawn` runs a guest process.
 * `previewUrl` is the iframe address for a virtual port.
 */
import { NN_BUILD } from '../shared/build-info';
import { DEFAULT_BUDGET_MB, DEFAULT_POOL_SIZE } from '../shared/constants';
import { novaError } from '../shared/errors';
import { Logger } from '../shared/logger';
import type { WorkerConfig } from '../shared/protocol';
import { RequestProxy } from '../network/request-proxy';
import { RelayHost } from '../network/relay-host';
import { WebSocketBridge } from '../network/ws-bridge';
import { previewUrl as formatPreviewUrl, type PreviewTarget } from '../network/preview-url';
import { formatPreviewLine } from '../network/preview-bridge';
import { ProcessHandle } from './process-handle';
import { detectFeatures, deriveRuntimeFeatures, type RuntimeFeatures } from './features';
import { Emitter, type Unsubscribe } from './events';
import { ProcessManager } from '../threading/process-manager';
import { SharedVFSController } from '../threading/shared-vfs';
import { SyncChannelController } from '../threading/sync-channel';
import { VfsBridge, createVfsSyncHandlers } from '../threading/vfs-bridge';
import { WorkerPool } from '../threading/worker-pool';
import { budgetBytesFromMb, MemoryVolume } from '../vfs/memory-volume';

/** Runtime lifecycle states (05 §6.1, 02 §5). */
export type RuntimeState = 'idle' | 'booting' | 'ready' | 'degraded' | 'failed' | 'disposed';

/** Preview routing mode (11 §4, ADR 0002). */
export type PreviewMode = 'path' | 'subdomain';

/** Options for `Runtime.boot()` (FR-1.2, 06 §8). */
export interface BootOptions {
  workerUrl?: string;
  serviceWorkerUrl?: string;
  instanceId?: string;
  previewOrigin?: string;
  previewMode?: PreviewMode;
  env?: Record<string, string>;
  memoryBudgetMb?: number;
  sharedVfsMb?: number;
  poolSize?: number;
  registryUrl?: string;
  wasmCdnUrl?: string;
  allowInstallScripts?: string[];
  egressProxy?: string;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
  /** Same-origin preview is refused unless this is set (11 §2). */
  unsafeSameOriginPreview?: boolean;
  /** Files written into the volume before the pool warms (`/project/server.js` → source). */
  files?: Record<string, string | Uint8Array>;
  hostOrigin?: string;
}

/** Events a host app can subscribe to (FR-1.7, S7.6). */
export interface RuntimeEvents {
  'server-ready': { port: number; pid: number; url: string };
  'server-close': { port: number; pid: number };
  'process-start': { pid: number; command: string };
  'process-exit': { pid: number; code: number; signal: string | null };
  error: { message: string };
  'preview-console': { level: string; args: string[] };
  'preview-error': { message: string; file?: string; line?: number; column?: number };
  'preview-navigate': { url: string };
}

const live = new Set<string>();

/**
 * One booted NovaNode instance in one tab (the SDK facade over the kernel, 05 §2).
 */
export class Runtime {
  /** Build hash of this SDK; must equal the worker's and Service Worker's (06 §10). */
  static readonly build: string = NN_BUILD;

  /** Probes plus mode. Accurate after `boot` resolves. */
  readonly features: RuntimeFeatures;
  private stateValue: RuntimeState = 'idle';
  private readonly events: Emitter<RuntimeEvents>;
  private readonly target: PreviewTarget;
  private readonly pm: ProcessManager;
  private readonly pool: WorkerPool;
  private readonly relay: RelayHost | undefined;
  private disposedFlag = false;

  private constructor(init: {
    features: RuntimeFeatures;
    target: PreviewTarget;
    pm: ProcessManager;
    pool: WorkerPool;
    relay?: RelayHost;
    state: RuntimeState;
    events: Emitter<RuntimeEvents>;
  }) {
    this.features = init.features;
    this.events = init.events;
    this.target = init.target;
    this.pm = init.pm;
    this.pool = init.pool;
    this.relay = init.relay;
    this.stateValue = init.state;
  }

  /** `idle` until boot resolves, then `ready` or `degraded`, then `disposed`. */
  get state(): RuntimeState {
    return this.stateValue;
  }

  /**
   * Boots a runtime (05 §5.1). Not isolated → `degraded`, never throws for that reason.
   * A second live runtime with the same `instanceId` throws `ERR_RUNTIME_EXISTS`.
   */
  static async boot(opts: BootOptions = {}): Promise<Runtime> {
    const instanceId = opts.instanceId ?? crypto.randomUUID();
    if (live.has(instanceId)) throw novaError('ERR_RUNTIME_EXISTS', { instanceId });
    live.add(instanceId);
    const features = deriveRuntimeFeatures(detectFeatures());
    const logger = Logger.create({ level: opts.logLevel ?? 'warn' });
    const mark = (text: string) => {
      if (typeof document === 'undefined') return;
      const el = document.getElementById('status');
      if (el) el.textContent = text;
    };
    try {
      mark('features');
      const previewOrigin = resolvePreviewOrigin(opts);
      if (typeof location !== 'undefined' && previewOrigin === location.origin && opts.unsafeSameOriginPreview) {
        logger.warn('preview origin equals the host origin; guest pages can read this origin');
      }
      const hostOrigin = opts.hostOrigin ?? (typeof location === 'undefined' ? 'https://host.localtest.me:5443' : location.origin);
      const volume = new MemoryVolume({ budgetBytes: budgetBytesFromMb(opts.memoryBudgetMb ?? DEFAULT_BUDGET_MB), logger });
      // Seed before SharedVFS maps the volume into a SAB — workers only see what is in the snapshot.
      seedFiles(volume, opts.files ?? {});
      const full = features.mode === 'full';
      const vfs = full ? new SharedVFSController({ volume, logger, sizeMb: opts.sharedVfsMb ?? 64 }) : undefined;
      const bridge = new VfsBridge({ volume, logger, ...(vfs ? { controller: vfs } : {}) });
      const sync = full ? new SyncChannelController({ logger, handlers: createVfsSyncHandlers({ volume, ...(vfs ? { controller: vfs } : {}) }) }) : undefined;
      const config: WorkerConfig = {
        instanceId,
        build: NN_BUILD,
        mode: full ? 'full' : 'degraded',
        logLevel: opts.logLevel ?? 'warn',
        hostOrigin,
        memoryBudgetMb: opts.memoryBudgetMb ?? DEFAULT_BUDGET_MB,
      };
      const pool = new WorkerPool({
        size: opts.poolSize ?? DEFAULT_POOL_SIZE,
        logger,
        volume,
        bridge,
        url: opts.workerUrl ?? '/__worker__.js',
        init: {
          config,
          ...(vfs ? { vfsSab: () => vfs.sab } : {}),
          ...(sync ? { syncSab: sync.sab } : {}),
        },
      });
      mark('pool');
      await pool.ready;
      mark('pool-ready');
      const pm = new ProcessManager({
        volume,
        pool,
        logger,
        bridge,
        ...(vfs ? { vfsController: vfs } : {}),
        ...(sync ? { syncChannel: sync } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      });
      sync?.mergeHandlers(pm.createSyncHandlers());
      const target: PreviewTarget = { previewOrigin, instanceId, mode: opts.previewMode ?? 'path' };
      let relay: RelayHost | undefined;
      const events = new Emitter<RuntimeEvents>();
      if (previewOrigin && typeof document !== 'undefined') {
        relay = new RelayHost({
          document,
          hostOrigin,
          previewOrigin,
          instanceId,
          build: NN_BUILD,
          addEventListener: (type, listener) => window.addEventListener(type, listener),
          removeEventListener: (type, listener) => window.removeEventListener(type, listener),
        });
        mark('relay');
        const port = await relay.start();
        mark('relay-ready');
        const proxy = new RequestProxy(pm.http, port as unknown as ConstructorParameters<typeof RequestProxy>[1]);
        proxy.start();
        const sockets = new WebSocketBridge({
          owner: (portNumber) => pm.ports.owner(portNumber),
          post: (pid, msg) => pm.postToProcess(pid, msg),
        });
        const previous = pm.onWorkerFrame;
        pm.onWorkerFrame = (pid, msg) => {
          previous?.(pid, msg);
          if (msg.type === 'ws-send' || msg.type === 'ws-close') sockets.fromWorker(msg);
        };
        window.addEventListener('message', (event: MessageEvent) => {
          if (event.origin !== previewOrigin) return;
          const data = event.data as { source?: string; type?: string; level?: string; args?: string[]; message?: string; file?: string; line?: number; column?: number; url?: string } | null;
          if (data?.source !== 'novanode-preview') return;
          if (data.type === 'ws-port') {
            const transferred = event.ports?.[0];
            if (transferred) {
              transferred.start?.();
              sockets.attach(transferred);
            }
          } else if (data.type === 'preview-console') {
            events.emit('preview-console', { level: data.level ?? 'log', args: data.args ?? [] });
          } else if (data.type === 'preview-error') {
            events.emit('preview-error', { message: data.message ?? '', ...(data.file ? { file: data.file } : {}), ...(data.line !== undefined ? { line: data.line } : {}), ...(data.column !== undefined ? { column: data.column } : {}) });
          } else if (data.type === 'preview-navigate' && data.url) {
            events.emit('preview-navigate', { url: data.url });
          }
        });
      }
      const runtime = new Runtime({ features, target, pm, pool, events, ...(relay ? { relay } : {}), state: full ? 'ready' : 'degraded' });
      runtime.bindKernelEvents();
      return runtime;
    } catch (err) {
      live.delete(instanceId);
      throw err;
    }
  }

  /** Subscribes to a runtime event. Returns an unsubscribe. */
  on<K extends keyof RuntimeEvents>(event: K, listener: (payload: RuntimeEvents[K]) => void): Unsubscribe {
    return this.events.on(event, listener);
  }

  /** Iframe URL for a guest port (FR-12.1). */
  previewUrl(port: number, path?: string): string {
    return formatPreviewUrl(this.target, port, path ?? '/');
  }

  /** Runs a guest command (FR-4.1). */
  async spawn(command: string, args: readonly string[] = [], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<ProcessHandle> {
    this.assertOpen();
    const proc = await this.pm.spawn(command, args, opts);
    return ProcessHandle.from(proc);
  }

  /** Kills every process, drops the relay, and frees the instance id (05 §6.1). */
  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    this.stateValue = 'disposed';
    live.delete(this.target.instanceId);
    this.relay?.dispose();
    this.pm.dispose();
    this.pool.dispose();
  }

  private assertOpen(): void {
    if (this.disposedFlag) throw novaError('ERR_INTERNAL', { detail: 'Runtime is disposed' });
  }

  private bindKernelEvents(): void {
    this.pm.ports.on('server-ready', ((event: { port: number; pid: number; url: string }) => {
      const url = this.previewUrl(event.port, '/');
      this.pm.writeStderr(event.pid, formatPreviewLine(url));
      this.events.emit('server-ready', { ...event, url });
    }) as (...args: unknown[]) => void);
    this.pm.ports.on('server-close', ((event: { port: number; pid: number }) => {
      this.events.emit('server-close', event);
    }) as (...args: unknown[]) => void);
    this.pm.on('process-exit', (event) => {
      this.events.emit('process-exit', { pid: event.pid, code: event.code, signal: event.signal });
    });
    this.pm.on('process-start', (event) => {
      this.events.emit('process-start', { pid: event.pid, command: event.command });
    });
  }
}

function resolvePreviewOrigin(opts: BootOptions): string {
  const origin = opts.previewOrigin ?? '';
  if (typeof location !== 'undefined' && origin && origin === location.origin && !opts.unsafeSameOriginPreview) {
    throw novaError('ERR_NOT_SUPPORTED', { api: 'same-origin preview', hint: 'pass unsafeSameOriginPreview: true for a local demo' });
  }
  return origin || 'https://preview.localtest.me:5444';
}

function seedFiles(volume: MemoryVolume, files: Record<string, string | Uint8Array>): void {
  const enc = new TextEncoder();
  for (const [path, content] of Object.entries(files)) {
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (dir && dir !== '/') volume.apply({ op: 'mkdir', path: dir, recursive: true });
    volume.apply({ op: 'write', path, data: typeof content === 'string' ? enc.encode(content) : content });
  }
}
