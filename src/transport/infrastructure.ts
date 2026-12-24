import type { LogEntry } from '../types.js';
import { RAW_CONSOLE_ERROR } from '../core/raw-console.js';

export { RAW_CONSOLE_ERROR };

export interface CircuitBreakerOptions {
  /** Short sink identifier used in console diagnostics. */
  readonly label: string;
  /** Number of consecutive failures before the breaker opens. */
  readonly breakAfter: number;
  /** Milliseconds the breaker stays open after tripping. */
  readonly openMs: number;
  /** Invoked once when the breaker trips. */
  onTrip?: (err: unknown, entry: LogEntry) => void;
  /** Invoked for each sub-threshold failure; defaults to {@link RAW_CONSOLE_ERROR}. */
  onPreTrip?: (err: unknown, failures: number) => void;
}

/**
 * Shared consecutive-failure circuit breaker for unreliable transports.
 *
 * While the breaker is open, delivery is still attempted (so a recovering peer
 * closes it on the next success), but diagnostics are suppressed and the open
 * window is extended on continued failure. A single trip diagnostic is emitted
 * via `onTrip` when the threshold is reached.
 */
export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;

  constructor(private readonly options: CircuitBreakerOptions) {}

  get isOpen(): boolean {
    return this.openUntil > 0 && Date.now() < this.openUntil;
  }

  /** Clear failure state after a successful delivery. */
  reset(): void {
    this.failures = 0;
    this.openUntil = 0;
  }

  /** Increment failures without emitting diagnostics (for async child events). */
  recordFailure(): void {
    this.failures += 1;
  }

  /** Record a failed delivery and emit the appropriate diagnostic. */
  fail(err: unknown, entry: LogEntry, silent = false): void {
    if (this.isOpen) {
      this.openUntil = Date.now() + this.options.openMs;
      return;
    }
    this.failures += 1;
    if (this.failures >= this.options.breakAfter) {
      this.openUntil = Date.now() + this.options.openMs;
      this.failures = 0;
      this.options.onTrip?.(err, entry);
      return;
    }
    if (silent) return;
    if (this.options.onPreTrip) {
      this.options.onPreTrip(err, this.failures);
    } else {
      RAW_CONSOLE_ERROR(`[lograil] ${this.options.label} failed:`, err);
    }
  }
}

/**
 * Return (creating on first use) a `globalThis`-shared state map keyed by
 * `symbol`, so multiple bundled copies of this library share one host listener.
 */
export function createGlobalState<K, V>(symbol: symbol): Map<K, V> {
  const g = globalThis as Record<symbol, Map<K, V> | undefined>;
  let state = g[symbol];
  if (!state) {
    state = new Map<K, V>();
    g[symbol] = state;
  }
  return state;
}

/** Remove the first matching subscriber and return the remaining count. */
export function removeSubscriber<S>(subscribers: S[], matches: (s: S) => boolean): number {
  const idx = subscribers.findIndex(matches);
  if (idx !== -1) subscribers.splice(idx, 1);
  return subscribers.length;
}

/** Subscriber shared by all channel-based peer receivers. */
export interface ChannelSubscriber<TEntry> {
  ingest: (entry: TEntry) => void;
  onLevelCommand?: (level: number) => void;
}

export interface ChannelState<TEntry, THandler> {
  subscribers: ChannelSubscriber<TEntry>[];
  handler: THandler;
}

/**
 * Manages a `globalThis`-shared registry of host listeners (one per channel key),
 * with fan-out to every subscriber and automatic listener teardown when the
 * last subscriber leaves.
 */
export class ChannelRegistry<K, TEntry, THandler> {
  private readonly state: Map<K, ChannelState<TEntry, THandler>>;

  constructor(
    symbol: symbol,
    private readonly attach: (key: K, handler: THandler) => void,
    private readonly detach: (key: K, handler: THandler) => void,
  ) {
    this.state = createGlobalState<K, ChannelState<TEntry, THandler>>(symbol);
  }

  subscribe(
    key: K,
    subscriber: ChannelSubscriber<TEntry>,
    createHandler: () => THandler,
  ): () => void {
    let channel = this.state.get(key);
    if (!channel) {
      const handler = createHandler();
      channel = { subscribers: [], handler };
      this.state.set(key, channel);
      this.attach(key, handler);
    }
    const target = channel;
    target.subscribers.push(subscriber);
    return () => {
      const remaining = removeSubscriber(
        target.subscribers,
        (s) => s.ingest === subscriber.ingest && s.onLevelCommand === subscriber.onLevelCommand,
      );
      if (remaining === 0) {
        this.state.delete(key);
        this.detach(key, target.handler);
      }
    };
  }

  /** Current subscribers for a channel (used by the host listener to fan out). */
  subscribers(key: K): readonly ChannelSubscriber<TEntry>[] {
    return this.state.get(key)?.subscribers ?? [];
  }

  /** Clear internal state (used by test reset helpers). */
  clear(): void {
    this.state.clear();
  }
}
