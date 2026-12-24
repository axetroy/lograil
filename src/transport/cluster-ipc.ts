import type { LogEntry, LogLevelCommand } from '../types.js';
import { isLogLevelCommand, normalizeLevel } from '../types.js';
import type { Transport } from './transport.js';
import { ChannelRegistry, CircuitBreaker, RAW_CONSOLE_ERROR } from './infrastructure.js';

/** IPC channel for cluster worker → primary communication. */
export const CLUSTER_IPC_CHANNEL = 'lograil:cluster:log';

export interface ClusterIpcTransportOptions {
  /** IPC channel used to reach the primary process. */
  channel?: string;
  /** Transport name. */
  name?: string;
}

/**
 * Worker-side transport that sends entries to the primary process via
 * `process.send()`. Safe to import in non-cluster environments — the write
 * call is a no-op when `process.send` is unavailable.
 *
 * A small circuit breaker protects against a dead primary: when the peer is
 * gone, `process.send` fails on every entry and the user-visible console
 * noise would be unbounded. The breaker tracks consecutive failures and,
 * after {@link ClusterIpcTransport.BREAK_AFTER} in a row, stops trying for
 * {@link ClusterIpcTransport.OPEN_MS} milliseconds. Once the channel
 * recovers, the breaker opens again on the next success.
 */
export class ClusterIpcTransport implements Transport {
  readonly name: string;
  readonly needsFormatted = false;
  private readonly channel: string;
  /** Optional hook, forwarded to the logger when the breaker opens. */
  onError?: (err: unknown, entry: LogEntry) => void;
  private static readonly BREAK_AFTER = 5;
  private static readonly OPEN_MS = 5_000;
  private readonly breaker: CircuitBreaker;

  constructor(options: ClusterIpcTransportOptions = {}) {
    this.name = options.name ?? 'cluster-ipc';
    this.channel = options.channel ?? CLUSTER_IPC_CHANNEL;
    this.breaker = new CircuitBreaker({
      label: 'cluster-ipc',
      breakAfter: ClusterIpcTransport.BREAK_AFTER,
      openMs: ClusterIpcTransport.OPEN_MS,
      onTrip: (_err, entry) =>
        this.onError?.(
          new Error(
            `cluster-ipc: primary unreachable ${ClusterIpcTransport.BREAK_AFTER} times in a row; breaker open for ${ClusterIpcTransport.OPEN_MS}ms`,
          ),
          entry,
        ),
      onPreTrip: (err) => RAW_CONSOLE_ERROR('[lograil] cluster-ipc primary unreachable:', err),
    });
  }

  /**
   * Send one entry. Returns a promise that settles on the IPC callback, so the
   * logger's core queue serializes writes and cannot accumulate unbounded
   * pending deliveries against a dead primary.
   */
  write(entry: LogEntry, _formatted: string): Promise<void> {
    const proc = process as unknown as {
      send?: (message: unknown, callback?: (err?: Error) => void) => boolean;
    };
    if (typeof proc.send !== 'function') return Promise.resolve();
    // While the breaker is open we still attempt delivery on every write
    // (so the channel can recover as soon as the peer comes back), but
    // per-entry error reporting is suppressed by the breaker.
    const message =
      this.channel === CLUSTER_IPC_CHANNEL
        ? entry
        : { __lograilCluster: true, channel: this.channel, entry };
    try {
      return new Promise<void>((resolve) => {
        proc.send?.(message, (err?: Error) => {
          if (err) this.breaker.fail(err, entry);
          else this.breaker.reset();
          resolve();
        });
      });
    } catch {
      /* process.send unavailable — drop silently */
      return Promise.resolve();
    }
  }

  /** Send a cross-process level command to the primary. */
  sendLevelCommand(level: number): void {
    try {
      const proc = process as unknown as {
        send?: (message: unknown, callback?: (err?: Error) => void) => boolean;
      };
      if (typeof proc.send === 'function') {
        const cmd: LogLevelCommand = { __lograilCmd: true, __lograilCmdType: 'setLevel', level };
        const message =
          this.channel === CLUSTER_IPC_CHANNEL
            ? cmd
            : { __lograilCluster: true, channel: this.channel, command: cmd };
        proc.send(message, (err?: Error) => {
          if (err) {
            this.breaker.recordFailure();
            RAW_CONSOLE_ERROR('[lograil] cluster-ipc level command failed:', err);
          } else {
            this.breaker.reset();
          }
        });
      }
    } catch {
      /* process.send unavailable — drop silently */
    }
  }
}

// ---- Primary-side receiver ------------------------------------------------

export interface ClusterReceiverOptions {
  /** Reserved for future use. Currently all cluster messages share one channel. */
  channel?: string;
}

const STATE_CLUSTER = Symbol('lograil:cluster-ipc:state');
const registry = new ChannelRegistry<string, LogEntry, (message: unknown) => void>(
  STATE_CLUSTER,
  (_channel, handler) => {
    const proc = process as unknown as {
      on?: (event: string, cb: (...a: unknown[]) => void) => void;
    };
    proc.on?.('message', handler);
  },
  (_channel, handler) => {
    const proc = process as unknown as {
      removeListener?: (event: string, cb: (...a: unknown[]) => void) => void;
    };
    proc.removeListener?.('message', handler);
  },
);

/**
 * Primary-side helper: listen on the cluster IPC channel and feed received
 * worker entries into the provided `ingest` callback (typically
 * `logger.ingestEntry`). Level-change commands are forwarded to
 * `onLevelCommand` when provided. Returns an unregister function.
 *
 * Multiple loggers can safely register on the same process; each receives its
 * own copy of every message. The 'message' listener is removed only when the
 * last subscriber unregisters.
 */
export function registerClusterReceiver(
  ingest: (entry: LogEntry) => void,
  options: ClusterReceiverOptions & { onLevelCommand?: (level: number) => void } = {},
): () => void {
  const onLevelCommand = options.onLevelCommand;
  const channel = options.channel ?? CLUSTER_IPC_CHANNEL;
  const proc = process as unknown as {
    on?: (event: string, cb: (...args: unknown[]) => void) => void;
    removeListener?: (event: string, cb: (...args: unknown[]) => void) => void;
  };
  if (!proc.on || !proc.removeListener) return () => {};
  return registry.subscribe(channel, { ingest, onLevelCommand }, () => (message: unknown): void => {
    if (
      message &&
      typeof message === 'object' &&
      (message as Record<string, unknown>).__lograilCluster === true &&
      (message as Record<string, unknown>).channel === channel
    ) {
      const wrapped = message as { command?: LogLevelCommand; entry?: LogEntry };
      if (wrapped.command && isLogLevelCommand(wrapped.command)) {
        for (const sub of registry.subscribers(channel)) {
          sub.onLevelCommand?.(normalizeLevel(wrapped.command.level));
        }
        return;
      }
      if (wrapped.entry) {
        for (const sub of registry.subscribers(channel)) sub.ingest(wrapped.entry);
        return;
      }
    }
    if (isLogLevelCommand(message)) {
      for (const sub of registry.subscribers(channel)) {
        sub.onLevelCommand?.(normalizeLevel(message.level));
      }
      return;
    }
    if (
      message &&
      typeof message === 'object' &&
      'level' in message &&
      'message' in message &&
      'timestamp' in message
    ) {
      const entry = message as LogEntry;
      for (const sub of registry.subscribers(channel)) sub.ingest(entry);
    }
  });
}

/** Reset internal state for testing. */
export function _resetClusterReceiverState(): void {
  registry.clear();
}
