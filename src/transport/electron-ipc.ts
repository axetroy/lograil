import type { LogEntry, LogLevelCommand } from '../types.js';
import { isLogLevelCommand, normalizeLevel } from '../types.js';
import type { Transport } from './transport.js';
import type { IpcRenderer } from 'electron';
import { getElectron } from '../runtime/electron-binding.js';
import { ChannelRegistry, CircuitBreaker, RAW_CONSOLE_ERROR } from './infrastructure.js';

/** Minimal view of "IpcRenderer" the transport actually needs. */
type IpcSender = Pick<IpcRenderer, 'send'>;
type IpcListener = IpcSender & {
  on?: (channel: string, listener: (event: unknown, payload: unknown) => void) => unknown;
  removeListener?: (
    channel: string,
    listener: (event: unknown, payload: unknown) => void,
  ) => unknown;
};

export const LOGRAIL_CHANNEL = 'lograil:log';

/**
 * Metadata key (on `LogEntry.metadata`) used to mark entries that originated
 * in a renderer process and arrived over IPC. The main runtime uses it to
 * route those entries to a dedicated renderer log file.
 */
export const RENDERER_PROCESS_MARKER = '__lograilProcess';
/** Internal routing marker that is not part of user-visible metadata. */
export const RENDERER_PROCESS_SYMBOL = Symbol.for('lograil:electron:renderer');

export interface ElectronIpcTransportOptions {
  /** IPC channel used to reach the main process. */
  channel?: string;
  /** Transport name. */
  name?: string;
  /**
   * Injected IPC sender. Use this when the renderer cannot reach
   * `require('electron')` itself (e.g. `nodeIntegration: false` +
   * `contextIsolation: true`): pass the `ipcRenderer` obtained from a preload
   * bridge instead of letting the transport call `require('electron')`.
   */
  ipcRenderer?: IpcSender;
}

interface PendingDelivery {
  promise: Promise<void>;
  resolve: () => void;
}

/**
 * Renderer-side transport. Forwards each log entry to the Electron main
 * process over IPC, where it is persisted by the main logger (the renderer
 * itself has no filesystem access). Uses structured cloning via
 * `ipcRenderer.send()`.
 *
 * A small circuit breaker protects against a dead main process: when the main
 * side is gone, `ipc.send` fails on every entry and the user-visible console
 * noise would be unbounded. The breaker tracks consecutive failures and,
 * after {@link ElectronIpcTransport.BREAK_AFTER} in a row, stops trying for
 * {@link ElectronIpcTransport.OPEN_MS} milliseconds. Once the channel
 * recovers, the breaker opens again on the next success.
 */
export class ElectronIpcTransport implements Transport {
  readonly name: string;
  readonly needsFormatted = false;
  readonly channel: string;
  /** Optional hook, forwarded to the logger when the breaker opens. */
  onError?: (err: unknown, entry: LogEntry) => void;
  private static readonly BREAK_AFTER = 5;
  private static readonly OPEN_MS = 5_000;
  private static readonly DRAIN_MS = 5_000;
  /** Hard cap on unacknowledged deliveries even if a peer never acks. */
  private static readonly MAX_PENDING = 1_000;
  private readonly breaker: CircuitBreaker;

  private injectedIpc?: IpcSender;
  private resolvedIpc?: IpcSender;
  private ackIpc?: IpcListener;
  private ackHandler?: (event: unknown, payload: unknown) => void;
  private ackListenerAttached = false;
  private readonly pending = new Map<string, PendingDelivery>();
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private static nextDeliveryId = 0;

  constructor(options: ElectronIpcTransportOptions = {}) {
    this.channel = options.channel ?? LOGRAIL_CHANNEL;
    this.name = options.name ?? `ipc:${this.channel}`;
    this.injectedIpc = options.ipcRenderer;
    this.breaker = new CircuitBreaker({
      label: `ipc transport (${this.name})`,
      breakAfter: ElectronIpcTransport.BREAK_AFTER,
      openMs: ElectronIpcTransport.OPEN_MS,
      onTrip: (_err, entry) =>
        this.onError?.(
          new Error(
            `electron-ipc: main process unreachable ${ElectronIpcTransport.BREAK_AFTER} times in a row; breaker open for ${ElectronIpcTransport.OPEN_MS}ms`,
          ),
          entry,
        ),
      onPreTrip: (err) =>
        RAW_CONSOLE_ERROR(`[lograil] ipc transport (${this.name}) send failed:`, err),
    });
  }

  private getIpc(): IpcSender | undefined {
    if (this.injectedIpc) return this.injectedIpc;
    if (!this.resolvedIpc) {
      try {
        this.resolvedIpc = getElectron().ipcRenderer;
      } catch {
        return undefined;
      }
    }
    return this.resolvedIpc;
  }

  private ensureAckListener(): void {
    if (this.ackListenerAttached) return;
    const ipc =
      (this.injectedIpc as IpcListener | undefined) ??
      (this.resolvedIpc as IpcListener | undefined);
    if (!ipc?.on) return;
    this.ackIpc = ipc;
    this.ackHandler = (_event, payload) => {
      if (
        payload &&
        typeof payload === 'object' &&
        (payload as { __lograilAck?: unknown }).__lograilAck === true &&
        typeof (payload as { id?: unknown }).id === 'string'
      ) {
        this.settle((payload as { id: string }).id);
      }
    };
    ipc.on(this.channel, this.ackHandler);
    this.ackListenerAttached = true;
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

  write(entry: LogEntry, _formatted: string): void {
    const ipc = this.getIpc();
    if (!ipc) return;
    this.ensureAckListener();
    // While the breaker is open we still attempt delivery on every write
    // (so the channel can recover as soon as the peer comes back), but
    // per-entry error reporting is suppressed by the breaker.
    const id = `electron:${++ElectronIpcTransport.nextDeliveryId}`;
    try {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      if (this.pending.size >= ElectronIpcTransport.MAX_PENDING) {
        const oldest = this.pending.keys().next().value;
        if (oldest !== undefined) this.settle(oldest);
      }
      const timer = setTimeout(() => this.settle(id), ElectronIpcTransport.DRAIN_MS);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, { promise, resolve });
      this.pendingTimers.set(id, timer);
      ipc.send(this.channel, { __lograilIpcEnvelope: true, id, entry });
      this.breaker.reset();
    } catch (err) {
      this.settle(id);
      this.breaker.fail(err, entry);
    }
  }

  /** Send a cross-process level command to the main process. */
  sendLevelCommand(level: number): void {
    const ipc = this.getIpc();
    if (!ipc) return;
    const cmd: LogLevelCommand = { __lograilCmd: true, __lograilCmdType: 'setLevel', level };
    try {
      ipc.send(this.channel, cmd);
      this.breaker.reset();
    } catch {
      this.breaker.recordFailure();
      /* command loss is not fatal */
    }
  }

  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    await Promise.all(Array.from(this.pending.values(), (d) => d.promise));
  }

  async close(): Promise<void> {
    await this.flush();
    if (this.ackListenerAttached && this.ackIpc?.removeListener && this.ackHandler) {
      this.ackIpc.removeListener(this.channel, this.ackHandler);
    }
    this.ackListenerAttached = false;
  }
}

export interface IpcReceiverOptions {
  channel?: string;
  /**
   * Electron webContents IDs allowed to change the main-process log level.
   * When omitted, level commands are rejected.
   */
  allowedLevelCommandSenderIds?: number[];
}

const STATE_ELECTRON = Symbol('lograil:electron-ipc:state');
const registry = new ChannelRegistry<string, LogEntry, (event: unknown, payload: unknown) => void>(
  STATE_ELECTRON,
  (channel, handler) => getElectron().ipcMain.on(channel, handler),
  (channel, handler) => getElectron().ipcMain.removeListener(channel, handler),
);

/**
 * Main-side helper: listen on the IPC channel and feed received renderer
 * entries into the provided `ingest` callback (typically `logger.ingestEntry`).
 * Level-change commands are forwarded to `onLevelCommand` when provided.
 * Multiple loggers can safely register on the same channel; each receives its
 * own copy of every message. The IPC listener is removed only when the last
 * subscriber unregisters.
 */
export function registerIpcReceiver(
  ingest: (entry: LogEntry) => void,
  options: IpcReceiverOptions & { onLevelCommand?: (level: number) => void } = {},
): () => void {
  const channel = options.channel ?? LOGRAIL_CHANNEL;
  const onLevelCommand = options.onLevelCommand;
  const allowedSenderIds = options.allowedLevelCommandSenderIds?.length
    ? new Set(options.allowedLevelCommandSenderIds)
    : undefined;
  return registry.subscribe(
    channel,
    { ingest, onLevelCommand },
    () =>
      (event: unknown, rawPayload: unknown): void => {
        let payload = rawPayload;
        if (
          payload &&
          typeof payload === 'object' &&
          (payload as { __lograilIpcEnvelope?: unknown }).__lograilIpcEnvelope === true &&
          typeof (payload as { id?: unknown }).id === 'string'
        ) {
          const envelope = payload as { id: string; entry: LogEntry };
          const sender = event as {
            reply?: (channel: string, payload: unknown) => void;
            sender?: { send?: (channel: string, payload: unknown) => void };
          };
          const ack = { __lograilAck: true, id: envelope.id };
          if (typeof sender.reply === 'function') sender.reply(channel, ack);
          else if (typeof sender.sender?.send === 'function') sender.sender.send(channel, ack);
          payload = envelope.entry;
        }
        const data = payload as LogEntry | LogLevelCommand;
        if (isLogLevelCommand(data)) {
          const senderId = (event as { sender?: { id?: number } })?.sender?.id;
          if (!allowedSenderIds || senderId === undefined || !allowedSenderIds.has(senderId)) {
            return;
          }
          for (const sub of registry.subscribers(channel)) {
            sub.onLevelCommand?.(normalizeLevel(data.level));
          }
          return;
        }
        const entry = data as LogEntry;
        for (const sub of registry.subscribers(channel)) {
          // Copy-on-write: mark renderer-origin with a Symbol outside the
          // user-visible metadata, so formatters/transports never render it.
          const marked = { ...entry } as LogEntry & {
            [RENDERER_PROCESS_SYMBOL]: 'renderer';
          };
          marked[RENDERER_PROCESS_SYMBOL] = 'renderer';
          sub.ingest(marked);
        }
      },
  );
}
