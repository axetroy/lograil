import type { LogEntry } from '../types.js';
import type { Transport } from '../transport/transport.js';
import type { Plugin, PluginContext } from './plugin.js';

function isThenable<T>(v: unknown): v is PromiseLike<T> {
  return (
    v !== null &&
    (typeof v === 'object' || typeof v === 'function') &&
    typeof (v as PromiseLike<T>).then === 'function'
  );
}

/**
 * Sentinel returned by {@link PluginManager.interceptSync} when a plugin's
 * `onEntry` hook is asynchronous and interception must continue in a Promise.
 * Allocated only on the async path so synchronous interception stays allocation-light.
 */
export class AsyncIntercept {
  constructor(readonly promise: Promise<LogEntry | null>) {}
}

/**
 * Manages plugin registration and lifecycle. The logger delegates entry
 * interception and transport registration to this manager.
 */
export class PluginManager {
  private plugins = new Map<string, Plugin>();
  private host: PluginContext;
  private destroyed = false;
  /** Count of plugins with an `onEntry` hook; gates the async intercept path. */
  private entryInterceptors = 0;
  /**
   * Error sink for a plugin's `onEntry` hook. A throwing hook must never drop
   * the entry silently or crash logging; the error is reported and the entry
   * proceeds unchanged.
   */
  onError?: (pluginName: string, err: unknown, entry?: LogEntry) => void;

  constructor(host: PluginContext) {
    this.host = host;
  }

  async register(plugin: Plugin): Promise<void> {
    if (this.destroyed) {
      throw new Error('Plugin manager has been destroyed');
    }
    if (this.plugins.has(plugin.name)) {
      throw new Error(`Plugin already registered: ${plugin.name}`);
    }
    this.plugins.set(plugin.name, plugin);
    if (plugin.onEntry) this.entryInterceptors++;
    try {
      await plugin.onInit?.(this.host);
    } catch (err) {
      if (plugin.onEntry) this.entryInterceptors--;
      this.plugins.delete(plugin.name);
      await this.destroyPlugin(plugin);
      throw err;
    }
  }

  /** Unregister a plugin by name. Its `onDestroy` hook (if any) is invoked. */
  unregister(name: string): void {
    const plugin = this.plugins.get(name);
    if (!plugin) return;
    if (plugin.onEntry) this.entryInterceptors--;
    this.plugins.delete(name);
    void this.destroyPlugin(plugin);
  }

  has(name: string): boolean {
    return this.plugins.has(name);
  }

  /** True when at least one plugin can intercept entries via `onEntry`. */
  hasEntryInterceptors(): boolean {
    return this.entryInterceptors > 0;
  }

  /**
   * Notify plugins that a transport was added (so `onTransport` hooks run).
   * Called by the logger's `addTransport`.
   */
  notifyTransport(transport: Transport): void {
    for (const plugin of this.plugins.values()) {
      try {
        plugin.onTransport?.(transport);
      } catch (err) {
        this.reportError(plugin.name, err);
      }
    }
  }

  /**
   * Run every plugin's `onEntry` hook in registration order. A plugin may
   * return `null` to drop the entry, or a modified entry to pass downstream.
   *
   * Each hook receives a **shallow copy** of the entry, not the shared
   * frozen original. A plugin that mutates the entry in place and then
   * throws therefore cannot leak its partial mutation to later plugins or to
   * the transports; the next hook still sees the last *returned* value.
   */
  /**
   * Run every plugin's `onEntry` hook synchronously when possible. Returns the
   * final entry (or `null` to drop it) when all hooks are synchronous, or an
   * {@link AsyncIntercept} wrapping the continuation Promise when a hook
   * returns a thenable. Avoids creating a Promise chain for the common case.
   */
  interceptSync(entry: LogEntry): LogEntry | null | AsyncIntercept {
    let current: LogEntry | null = entry;
    const iterator = this.plugins.values();
    for (;;) {
      const step = iterator.next();
      if (step.done || !current) return current;
      const plugin = step.value;
      if (!plugin.onEntry) continue;
      try {
        // Shallow snapshot: the plugin may read freely; if it mutates in
        // place and throws, the mutation stays local to this copy.
        const snapshot: LogEntry = { ...current };
        const before = current;
        const result = plugin.onEntry(snapshot);
        if (isThenable<LogEntry | null>(result)) {
          return new AsyncIntercept(
            this.asyncInterceptFrom(iterator, Promise.resolve(result), plugin, before, entry),
          );
        }
        // `null` / `undefined` is an explicit drop signal from the plugin.
        current = result === null || result === undefined ? null : result;
      } catch (err) {
        this.reportError(plugin.name, err, entry);
        // Keep the last good value; a faulty plugin must not drop or
        // mutate the entry that reaches the transports.
      }
    }
  }

  /** Await the plugin that returned a thenable, then run the remaining hooks. */
  private async asyncInterceptFrom(
    iterator: IterableIterator<Plugin>,
    pending: Promise<LogEntry | null>,
    plugin: Plugin,
    before: LogEntry,
    originalEntry: LogEntry,
  ): Promise<LogEntry | null> {
    let current: LogEntry | null;
    try {
      const result = await pending;
      current = result === null || result === undefined ? null : result;
    } catch (err) {
      this.reportError(plugin.name, err, originalEntry);
      current = before;
    }
    for (const rest of iterator) {
      if (!current) return null;
      if (!rest.onEntry) continue;
      try {
        const snapshot: LogEntry = { ...current };
        const result = await rest.onEntry(snapshot);
        current = result === null || result === undefined ? null : result;
      } catch (err) {
        this.reportError(rest.name, err, originalEntry);
      }
    }
    return current;
  }

  /** Promise-based interception for callers that need an async result. */
  async intercept(entry: LogEntry): Promise<LogEntry | null> {
    const result = this.interceptSync(entry);
    return result instanceof AsyncIntercept ? result.promise : result;
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    const plugins = Array.from(this.plugins.values());
    this.plugins.clear();
    this.entryInterceptors = 0;
    for (const plugin of plugins) {
      await this.destroyPlugin(plugin);
    }
  }

  private async destroyPlugin(plugin: Plugin): Promise<void> {
    try {
      await plugin.onDestroy?.();
    } catch (err) {
      this.reportError(plugin.name, err);
    }
  }

  private reportError(pluginName: string, err: unknown, entry?: LogEntry): void {
    try {
      this.onError?.(pluginName, err, entry);
    } catch {
      // Error reporting must not prevent another plugin hook from running.
    }
  }
}
