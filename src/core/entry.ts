import type { LogEntry } from '../types.js';
import { EMPTY_RECORD } from '../context/context.js';

/** Shared frozen empty args array — reused when a log call has no arguments,
 *  so `freezeEntry` can skip allocating and freezing a fresh array. */
export const EMPTY_ARGS: readonly unknown[] = Object.freeze([]);

/**
 * An entry that has crossed the immutability boundary: the entry itself and its
 * `context`, `metadata` and `args` containers are frozen. Nested values are
 * intentionally NOT deep-frozen (that would defeat the zero-copy goal) and must
 * be treated as immutable by convention.
 */
export type FrozenLogEntry = Readonly<LogEntry> & {
  readonly context: Readonly<Record<string, unknown>>;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly args: readonly unknown[];
};

/**
 * Freeze a {@link LogEntry} at its transport boundary so it can be shared by
 * reference (zero-copy) across all transports, plugins and formatters without
 * any of them being able to mutate it.
 *
 * Behaviour:
 * - The entry and its `context` / `metadata` / `args` containers are frozen.
 * - When `context` is the logger's *live* ambient context (not already a frozen,
 *   safe object) it is first copied into a fresh frozen snapshot. This prevents
 *   us from freezing the logger's shared state and ensures an already-emitted
 *   entry can never be mutated by a later `setContext`.
 * - It is a no-op (and idempotent) when the entry is already frozen.
 *
 * Nested values are left unfrozen on purpose: deep-freezing a potentially large
 * object graph on every log call would erase the zero-copy performance benefit.
 */
export function freezeEntry<T extends LogEntry>(entry: T): T & FrozenLogEntry {
  if (Object.isFrozen(entry)) return entry as T & FrozenLogEntry;

  const ctx = entry.context;
  const meta = entry.metadata;
  (entry as { context: Record<string, unknown> }).context =
    ctx === EMPTY_RECORD || Object.isFrozen(ctx) ? ctx : Object.freeze({ ...ctx });

  // Skip cloning/freezing when empty: the shared `EMPTY_RECORD` sentinel is
  // already frozen and reused by reference, so the common (no-metadata) path
  // allocates nothing here.
  (entry as { metadata: Record<string, unknown> }).metadata =
    meta === EMPTY_RECORD || Object.isFrozen(meta) ? meta : Object.freeze({ ...meta });

  // `Object.freeze` is a no-op when already frozen; checking first only adds
  // an extra runtime call on the hot path.
  Object.freeze(entry.args);

  return Object.freeze(entry) as T & FrozenLogEntry;
}
