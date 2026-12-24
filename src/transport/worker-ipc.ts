import type { LogEntry, LogLevelCommand } from '../types.js';
import { isLogLevelCommand, normalizeLevel } from '../types.js';
import type { Transport } from './transport.js';
import { getWorkerParentPort } from '../shims/index.js';
import {
  CircuitBreaker,
  createGlobalState,
  removeSubscriber,
  type ChannelSubscriber,
  type ChannelState,
} from './infrastructure.js';

/** Minimal view of the `postMessage` function available in Web Workers and Node worker_threads. */
type PostMessageFn = (message: unknown, transfer?: unknown[]) => void;
/** Minimal view of a Worker-like target that can receive messages. */
type MessageTarget = {
  postMessage: PostMessageFn;
};

interface PendingDelivery {
  promise: Promise<void>;
  resolve: () => void;
}

export interface WorkerIpcTransportOptions {
  /** Transport name. */
  name?: string;
}

/**
 * Worker-side transport that sends entries to the main thread via
 * `self.postMessage()`. Safe to import in non-Worker environments — the write
 * call is a no-op when `self.postMessage` is unavailable.
 *
 * A small circuit breaker protects against a dead main thread: when the peer
 * is gone, every `postMessage` throws and the user-visible noise would be
 * unbounded. The breaker tracks consecutive failures and, after
 * {@link WorkerIpcTransport.BREAK_AFTER} in a row, suppresses per-entry
 * error reporting for {@link WorkerIpcTransport.OPEN_MS} milliseconds.
 * Delivery is still attempted on every write (so the channel recovers as
 * soon as the peer returns); a single "breaker open" diagnostic is emitted
 * when the breaker trips, and the window is extended while failures
 * continue.
 */
export class WorkerIpcTransport implements Transport {
  readonly name: string;
  readonly needsFormatted = false;
  /** Optional hook, forwarded to the logger when the breaker opens. */
  onError?: (err: unknown, entry: LogEntry) => void;
  private static readonly DRAIN_MS = 5_000;
  private static readonly MAX_PENDING = 1_000;
  private static readonly BREAK_AFTER = 5;
  private static readonly OPEN_MS = 5_000;
  private readonly breaker: CircuitBreaker;

  private readonly pending = new Map<string, PendingDelivery>();
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private ackListenerAttached = false;
  private ackListener?: (event: unknown) => void;
  private static nextDeliveryId = 0;

  constructor(options: WorkerIpcTransportOptions = {}) {
    this.name = options.name ?? 'worker-ipc';
    this.breaker = new CircuitBreaker({
      label: 'worker-ipc',
      breakAfter: WorkerIpcTransport.BREAK_AFTER,
      openMs: WorkerIpcTransport.OPEN_MS,
      onTrip: (_err, entry) =>
        this.onError?.(
          new Error(
            `worker-ipc: main thread unreachable ${WorkerIpcTransport.BREAK_AFTER} times in a row; breaker open for ${WorkerIpcTransport.OPEN_MS}ms`,
          ),
          entry,
        ),
      onPreTrip: () => undefined,
    });
    const nodeParentPort = getWorkerParentPort();
    const target =
      (nodeParentPort as unknown as {
        on?: (event: string, handler: (value: unknown) => void) => void;
      } | null) ?? null;
    if (target?.on && !this.ackListenerAttached) {
      this.ackListener = (payload) => {
        if (
          payload &&
          typeof payload === 'object' &&
          (payload as { __lograilAck?: unknown }).__lograilAck === true &&
          typeof (payload as { id?: unknown }).id === 'string'
        ) {
          this.settle((payload as { id: string }).id);
        }
      };
      target.on('message', this.ackListener);
      this.ackListenerAttached = true;
    }
    if (!this.ackListenerAttached && typeof globalThis !== 'undefined') {
      const workerSelf = (
        globalThis as {
          self?: {
            addEventListener?: (event: string, handler: (event: unknown) => void) => void;
          };
        }
      ).self;
      if (typeof workerSelf?.addEventListener === 'function') {
        this.ackListener = (event) => {
          const payload =
            event && typeof event === 'object' && 'data' in event
              ? (event as { data: unknown }).data
              : event;
          if (
            payload &&
            typeof payload === 'object' &&
            (payload as { __lograilAck?: unknown }).__lograilAck === true &&
            typeof (payload as { id?: unknown }).id === 'string'
          ) {
            this.settle((payload as { id: string }).id);
          }
        };
        workerSelf.addEventListener('message', this.ackListener);
        this.ackListenerAttached = true;
      }
    }
  }

  /** Resolve and clean up one pending delivery (on ack, timeout or eviction). */
  private settle(id: string): void {
    const timer = this.pendingTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.pendingTimers.delete(id);
    }
    const delivery = this.pending.get(id);
    if (!delivery) return;
    this.pending.delete(id);
    delivery.resolve();
  }

  private getTarget(): MessageTarget | null {
    const nodeParentPort = getWorkerParentPort();
    return (
      (nodeParentPort as unknown as MessageTarget | null) ??
      (typeof self !== 'undefined' ? (self as unknown as MessageTarget) : null)
    );
  }

  write(entry: LogEntry, _formatted: string): void {
    try {
      const target = this.getTarget();
      if (!target || typeof target.postMessage !== 'function') return;
      // While the breaker is open we still attempt delivery on every write
      // (so the channel can recover as soon as the peer comes back), but
      // per-entry error reporting is suppressed by the breaker.
      const id = `worker:${++WorkerIpcTransport.nextDeliveryId}`;
      try {
        let resolve!: () => void;
        const promise = new Promise<void>((r) => {
          resolve = r;
        });
        if (this.pending.size >= WorkerIpcTransport.MAX_PENDING) {
          const oldest = this.pending.keys().next().value;
          if (oldest !== undefined) this.settle(oldest);
        }
        const timer = setTimeout(() => this.settle(id), WorkerIpcTransport.DRAIN_MS);
        if (typeof timer.unref === 'function') timer.unref();
        this.pending.set(id, { promise, resolve });
        this.pendingTimers.set(id, timer);
        target.postMessage({ __lograilWorkerEnvelope: true, id, entry });
        this.breaker.reset();
      } catch (err) {
        this.settle(id);
        this.breaker.fail(err, entry);
      }
    } catch {
      /* postMessage unavailable or failed — drop silently */
    }
  }

  /** Send a cross-process level command to the main thread. */
  sendLevelCommand(level: number): void {
    try {
      const target = this.getTarget();
      if (target && typeof target.postMessage === 'function') {
        const cmd: LogLevelCommand = { __lograilCmd: true, __lograilCmdType: 'setLevel', level };
        target.postMessage(cmd);
        this.breaker.reset();
      }
    } catch {
      /* postMessage unavailable — drop silently */
    }
  }

  async close(): Promise<void> {
    await this.flush();
  }

  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    await Promise.all(Array.from(this.pending.values(), (d) => d.promise));
  }
}

export interface WorkerReceiverOptions {
  /** Specific Worker instance to listen on. If omitted, listens on `self.onmessage` (shared worker / global). */
  worker?: MessageTarget;
}

const STATE_WORKER = Symbol('lograil:worker-ipc:state');
function getWorkerState(): Map<symbol, ChannelState<LogEntry, (event: MessageEvent) => void>> {
  return createGlobalState<symbol, ChannelState<LogEntry, (event: MessageEvent) => void>>(
    STATE_WORKER,
  );
}

/**
 * Main-thread helper: listen for worker entries and feed them into the
 * provided `ingest` callback (typically `logger.ingestEntry`). Level-change
 * commands are forwarded to `onLevelCommand` when provided.
 * Returns an unregister function.
 *
 * Works with `Worker` instances (dedicated workers). For a specific worker
 * pass `worker: myWorkerInstance`; otherwise listens on `self.onmessage`
 * for shared-worker / broadcast-channel patterns. When an explicit `worker`
 * is given and it exposes a single-slot `onmessage` property, the
 * pre-existing handler (if any) is saved and restored by the returned
 * unregister function, so it is not silently clobbered.
 */
export function registerWorkerReceiver(
  ingest: (entry: LogEntry) => void,
  options: WorkerReceiverOptions & { onLevelCommand?: (level: number) => void } = {},
): () => void {
  const onLevelCommand = options.onLevelCommand;
  const handler = (event: MessageEvent): void => {
    const data = event.data;
    if (
      data &&
      typeof data === 'object' &&
      (data as { __lograilWorkerEnvelope?: unknown }).__lograilWorkerEnvelope === true &&
      typeof (data as { id?: unknown }).id === 'string'
    ) {
      const envelope = data as { id: string; entry: LogEntry };
      ingest(envelope.entry);
      if (worker && 'postMessage' in worker && typeof worker.postMessage === 'function') {
        worker.postMessage({ __lograilAck: true, id: envelope.id });
      }
      return;
    }
    if (
      data &&
      typeof data === 'object' &&
      '__lograilWorker' in data &&
      data.__lograilWorker === true &&
      'entry' in data
    ) {
      ingest(data.entry as LogEntry);
    } else if (isLogLevelCommand(data)) {
      onLevelCommand?.(normalizeLevel(data.level));
    }
  };
  const worker = options.worker as unknown as
    | { onmessage: ((e: MessageEvent) => void) | null; on?: never }
    | {
        on?: (event: string, handler: (data: unknown) => void) => void;
        off?: (event: string, handler: (data: unknown) => void) => void;
        removeListener?: (event: string, handler: (data: unknown) => void) => void;
        postMessage?: (message: unknown) => void;
        onmessage?: never;
      }
    | undefined;
  if (worker && typeof worker === 'object') {
    if ('on' in worker && typeof worker.on === 'function') {
      // Node Worker instance — worker.on('message', handler)
      // Node passes raw data (not MessageEvent), so adapt:
      const nodeHandler = (data: unknown): void => {
        if (
          data &&
          typeof data === 'object' &&
          (data as { __lograilWorkerEnvelope?: unknown }).__lograilWorkerEnvelope === true &&
          typeof (data as { id?: unknown }).id === 'string'
        ) {
          const envelope = data as { id: string; entry: LogEntry };
          ingest(envelope.entry);
          worker.postMessage?.({ __lograilAck: true, id: envelope.id });
          return;
        }
        if (isLogLevelCommand(data)) {
          onLevelCommand?.(normalizeLevel(data.level));
          return;
        }
        if (
          data &&
          typeof data === 'object' &&
          '__lograilWorker' in data &&
          (data as Record<string, unknown>).__lograilWorker === true &&
          'entry' in data
        ) {
          ingest((data as { entry: LogEntry }).entry);
        }
      };
      worker.on('message', nodeHandler);
      return () => {
        if (typeof worker.off === 'function') {
          worker.off('message', nodeHandler);
        } else {
          worker.removeListener?.('message', nodeHandler);
        }
      };
    }
    if ('onmessage' in worker) {
      // Web Worker — dedicated worker onmessage (single-slot property).
      // Save the pre-existing handler so the cleanup can restore it (P2-13):
      // a page that already set `worker.onmessage` for other IPC would
      // otherwise silently lose that handler.
      const prev = worker.onmessage;
      worker.onmessage = handler;
      return () => {
        if (worker.onmessage === handler) worker.onmessage = prev ?? null;
      };
    }
  }
  // Global self.onmessage — shared worker / fallback
  const stateMap = getWorkerState();
  let globalState = stateMap.get(STATE_WORKER);
  if (!globalState) {
    // First subscriber — attach a single handler that fans out to all subscribers.
    const subscribers: ChannelSubscriber<LogEntry>[] = [];
    const targetSelf = typeof self !== 'undefined' ? self : null;
    const globalHandler = (event: MessageEvent): void => {
      const data = event.data;
      if (
        data &&
        typeof data === 'object' &&
        (data as { __lograilWorkerEnvelope?: unknown }).__lograilWorkerEnvelope === true &&
        typeof (data as { id?: unknown }).id === 'string'
      ) {
        const envelope = data as { id: string; entry: LogEntry };
        for (const sub of subscribers) sub.ingest(envelope.entry);
        if (
          targetSelf &&
          typeof (targetSelf as { postMessage?: unknown }).postMessage === 'function'
        ) {
          (targetSelf as { postMessage: (message: unknown) => void }).postMessage({
            __lograilAck: true,
            id: envelope.id,
          });
        }
        return;
      }
      if (
        data &&
        typeof data === 'object' &&
        '__lograilWorker' in data &&
        data.__lograilWorker === true &&
        'entry' in data
      ) {
        for (const sub of subscribers) sub.ingest(data.entry as LogEntry);
      } else if (isLogLevelCommand(data)) {
        for (const sub of subscribers) sub.onLevelCommand?.(normalizeLevel(data.level));
      }
    };
    if (targetSelf) {
      targetSelf.addEventListener('message', globalHandler as EventListener);
      globalState = { subscribers, handler: globalHandler };
      stateMap.set(STATE_WORKER, globalState);
    }
  }
  if (!globalState) {
    // No `self` available in this environment — no-op
    return () => {};
  }
  const activeState = globalState;
  activeState.subscribers.push({ ingest, onLevelCommand });
  return () => {
    const remaining = removeSubscriber(
      activeState.subscribers,
      (s) => s.ingest === ingest && s.onLevelCommand === onLevelCommand,
    );
    if (remaining === 0) {
      const targetSelf = typeof self !== 'undefined' ? self : null;
      if (targetSelf) {
        targetSelf.removeEventListener('message', activeState.handler as EventListener);
        if (targetSelf.onmessage === activeState.handler) {
          targetSelf.onmessage = null;
        }
      }
      stateMap.delete(STATE_WORKER);
    }
  };
}

/** Reset internal state for testing. */
export function _resetWorkerReceiverState(): void {
  getWorkerState().delete(STATE_WORKER);
}
