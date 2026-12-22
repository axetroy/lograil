import type { LogEntry } from '../types.js';
import type { Transport } from './transport.js';
import type { LogLevelCommand } from '../types.js';
import { isLogLevelCommand } from '../types.js';
import { normalizeLevel } from '../types.js';
import { getWorkerParentPort } from '../shims/index.js';
/** Minimal view of the `postMessage` function available in Web Workers and Node worker_threads. */
type PostMessageFn = (message: unknown, transfer?: unknown[]) => void;
/** Minimal view of a Worker-like target that can receive messages. */
type MessageTarget = {
  postMessage: PostMessageFn;
};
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
  private consecutiveFailures = 0;
  private breakerOpenUntil = 0;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly pendingResolve = new Map<string, () => void>();
  private ackListenerAttached = false;
  private ackListener?: (event: unknown) => void;
  private static nextDeliveryId = 0;
  private static readonly DRAIN_MS = 5_000;
  private static readonly BREAK_AFTER = 5;
  private static readonly OPEN_MS = 5_000;

  constructor(options: WorkerIpcTransportOptions = {}) {
    this.name = options.name ?? 'worker-ipc';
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
          const id = (payload as { id: string }).id;
          this.pendingResolve.get(id)?.();
          this.pendingResolve.delete(id);
          this.pending.delete(id);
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
            const id = (payload as { id: string }).id;
            this.pendingResolve.get(id)?.();
            this.pendingResolve.delete(id);
            this.pending.delete(id);
          }
        };
        workerSelf.addEventListener('message', this.ackListener);
        this.ackListenerAttached = true;
      }
    }
  }

  write(entry: LogEntry, _formatted: string): void {
    try {
      // While the breaker is open we still attempt delivery on every write
      // (so the channel can recover as soon as the peer comes back), but we
      // suppress the per-entry error reporting that would otherwise spam the
      // console. A single "breaker open" diagnostic is emitted when the
      // breaker trips; individual failures inside the open window are silent.
      const breakerOpen = this.breakerOpenUntil > 0 && Date.now() < this.breakerOpenUntil;
      const nodeParentPort = getWorkerParentPort();
      const target =
        (nodeParentPort as unknown as MessageTarget | null) ??
        (typeof self !== 'undefined' ? (self as unknown as MessageTarget) : null);
      if (target && typeof target.postMessage === 'function') {
        try {
          const id = `worker:${++WorkerIpcTransport.nextDeliveryId}`;
          let resolvePending: (() => void) | undefined;
          const pending = new Promise<void>((resolve) => {
            resolvePending = resolve;
          });
          this.pending.set(id, pending);
          this.pendingResolve.set(id, () => resolvePending?.());
          target.postMessage({ __lograilWorkerEnvelope: true, id, entry });
          this.consecutiveFailures = 0;
          this.breakerOpenUntil = 0;
        } catch {
          if (breakerOpen) {
            // Still failing while the breaker is open — extend the window so
            // a permanently-dead peer does not produce unbounded noise.
            this.breakerOpenUntil = Date.now() + WorkerIpcTransport.OPEN_MS;
            return;
          }
          this.consecutiveFailures += 1;
          if (this.consecutiveFailures >= WorkerIpcTransport.BREAK_AFTER) {
            this.breakerOpenUntil = Date.now() + WorkerIpcTransport.OPEN_MS;
            this.consecutiveFailures = 0;
            this.onError?.(
              new Error(
                `worker-ipc: main thread unreachable ${WorkerIpcTransport.BREAK_AFTER} times in a row; breaker open for ${WorkerIpcTransport.OPEN_MS}ms`,
              ),
              entry,
            );
          }
        }
      }
    } catch {
      /* postMessage unavailable or failed — drop silently */
    }
  }
  /** Send a cross-process level command to the main thread. */
  sendLevelCommand(level: number): void {
    try {
      const nodeParentPort = getWorkerParentPort();
      const target =
        (nodeParentPort as unknown as MessageTarget | null) ??
        (typeof self !== 'undefined' ? (self as unknown as MessageTarget) : null);
      if (target && typeof target.postMessage === 'function') {
        const cmd: LogLevelCommand = { __lograilCmd: true, __lograilCmdType: 'setLevel', level };
        target.postMessage(cmd);
        this.consecutiveFailures = 0;
        this.breakerOpenUntil = 0;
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
    const pending = Array.from(this.pending.values());
    await Promise.race([
      Promise.all(pending),
      new Promise<void>((resolve) => setTimeout(resolve, WorkerIpcTransport.DRAIN_MS)),
    ]);
  }
}
export interface WorkerReceiverOptions {
  /** Specific Worker instance to listen on. If omitted, listens on `self.onmessage` (shared worker / global). */
  worker?: MessageTarget;
}
/**
 * Subscriber entry tracked on globalThis so that multiple bundled copies of
 * this module (e.g. from node_modules hoisting or chunk splitting) share the
 * same registration set instead of each keeping their own independent one.
 */
interface _WorkerSubscriber {
  ingest: (entry: LogEntry) => void;
  onLevelCommand?: (level: number) => void;
}
interface _WorkerGlobalState {
  subscribers: _WorkerSubscriber[];
  handler: (event: MessageEvent) => void;
}
const _STATE_WORKER = Symbol('lograil:worker-ipc:state');
function _getWorkerState(): Map<symbol, _WorkerGlobalState> {
  if (typeof globalThis !== 'undefined' && _STATE_WORKER in globalThis)
    return globalThis[_STATE_WORKER as unknown as keyof typeof globalThis] as Map<
      symbol,
      _WorkerGlobalState
    >;
  const m = new Map<symbol, _WorkerGlobalState>();
  if (typeof globalThis !== 'undefined')
    (globalThis as Record<symbol, Map<symbol, _WorkerGlobalState>>)[_STATE_WORKER] = m;
  return m;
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
  const stateMap = _getWorkerState();
  let globalState = stateMap.get(_STATE_WORKER);
  if (!globalState) {
    // First subscriber — attach a single handler that fans out to all subscribers.
    const subscribers: _WorkerSubscriber[] = [];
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
        for (const sub of subscribers) {
          sub.ingest(data.entry as LogEntry);
        }
      } else if (isLogLevelCommand(data)) {
        for (const sub of subscribers) {
          sub.onLevelCommand?.(normalizeLevel(data.level));
        }
      }
    };
    if (targetSelf) {
      targetSelf.addEventListener('message', globalHandler as EventListener);
      globalState = { subscribers, handler: globalHandler };
      stateMap.set(_STATE_WORKER, globalState);
    }
  }
  if (!globalState) {
    // No `self` available in this environment — no-op
    return () => {};
  }
  globalState.subscribers.push({ ingest, onLevelCommand });
  return () => {
    const idx = globalState.subscribers.findIndex(
      (s) => s.ingest === ingest && s.onLevelCommand === onLevelCommand,
    );
    if (idx !== -1) globalState.subscribers.splice(idx, 1);
    if (globalState.subscribers.length === 0) {
      const targetSelf = typeof self !== 'undefined' ? self : null;
      if (targetSelf) {
        targetSelf.removeEventListener('message', globalState.handler as EventListener);
        // Restore previous onmessage if it was set by something else
        if (targetSelf.onmessage === globalState.handler) {
          targetSelf.onmessage = null;
        }
      }
      stateMap.delete(_STATE_WORKER);
    }
  };
}
/** Reset internal state for testing. */
export function _resetWorkerReceiverState(): void {
  const stateMap = _getWorkerState();
  stateMap.delete(_STATE_WORKER);
}
