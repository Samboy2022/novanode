/**
 * `node:events` (10 §2, S6.1).
 *
 * Backed by the vendored Node `events` module (v3.3.0), which is the implementation Node ships, so
 * listener ordering, `error` semantics, `captureRejections`, `once`, the async-iterator `on` and
 * `getEventListeners` all match without reimplementation.
 *
 * The vendored file is CommonJS (`module.exports = EventEmitter`, with `EventEmitter.EventEmitter`
 * pointing back at itself), so the namespace view exposes the constructor and its statics at the
 * top level — that is what `require('events').once` and `import { once } from 'node:events'` need.
 */
import * as vendor from 'events';

/** `node:events` exports. */
export interface EventsBuiltin {
  EventEmitter: unknown;
  once: unknown;
  on: unknown;
  getEventListeners: unknown;
  listenerCount: unknown;
  getMaxListeners: unknown;
  setMaxListeners: unknown;
  addAbortListener: unknown;
  captureRejectionSymbol: unknown;
  errorMonitor: unknown;
  defaultMaxListeners: number;
  usingDomains: boolean;
  init: () => void;
  [key: string]: unknown;
}

/**
 * Builds `node:events`.
 *
 * `EventEmitter.defaultMaxListeners` is a live writable static in Node, so it is copied as a value
 * and kept writable here; packages that raise it (many do) then see their own value.
 */
export function createEventsBuiltin(): EventsBuiltin {
  const source = vendor as unknown as Record<string, unknown>;
  // The vendored file is CommonJS. Depending on how the bundler hoists it, the constructor is
  // either the namespace itself, `.EventEmitter` (Node's self-reference) or `.default`.
  const candidate = (source.EventEmitter ?? source.default ?? source) as Record<string, unknown> | undefined;
  if (!candidate) throw new Error('vendored node:events did not expose EventEmitter');
  const ctor = candidate;

  return {
    EventEmitter: ctor,
    once: ctor.once,
    on: ctor.on,
    getEventListeners: ctor.getEventListeners,
    listenerCount: ctor.listenerCount,
    getMaxListeners: ctor.getMaxListeners,
    setMaxListeners: ctor.setMaxListeners,
    addAbortListener: ctor.addAbortListener,
    captureRejectionSymbol: ctor.captureRejectionSymbol,
    errorMonitor: ctor.errorMonitor,
    defaultMaxListeners: (ctor.defaultMaxListeners as number | undefined) ?? 10,
    usingDomains: false,
    init: () => undefined,
  };
}
