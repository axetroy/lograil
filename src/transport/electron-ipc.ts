import type { LogEntry } from '../types.js';
import type { Transport } from './transport.js';
import type { LogLevelCommand } from '../types.js';
import { isLogLevelCommand, normalizeLevel } from '../types.js';
import type { IpcRenderer } from 'electron';
import { getElectron } from '../runtime/electron-binding.js';

// Captured at module load so error reporting never recurses into itself.
const RAW_CONSOLE_ERROR: (...args: unknown[]) => void =
  typeof console !== 'undefined' && typeof console.error === 'function'
    ? console.error.bind(console)
    : () => {};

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
  private consecutiveFailures = 0;
  private breakerOpenUntil = 0;
  private static readonly BREAK_AFTER = 5;
  private static readonly OPEN_MS = 5_000;
  private static readonly DRAIN_MS = 5_000;

  private injectedIpc?: IpcSender;
  private resolvedIpc?: IpcSender;
  private ackIpc?: IpcListener;
  private ackHandler?: (event: unknown, payload: unknown) => void;
  private ackListenerAttached = false;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly pendingResolve = new Map<string, () => void>();
  private static nextDeliveryId = 0;

  constructor(options: ElectronIpcTransportOptions = {}) {
    this.channel = options.channel ?? LOGRAIL_CHANNEL;
    this.name = options.name ?? `ipc:${this.channel}`;
    this.injectedIpc = options.ipcRenderer;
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
        const id = (payload as { id: string }).id;
        this.pendingResolve.get(id)?.();
        this.pendingResolve.delete(id);
        this.pending.delete(id);
      }
    };
    ipc.on(this.channel, this.ackHandler);
    this.ackListenerAttached = true;
  }

  write(entry: LogEntry, _formatted: string): void {
    const ipc = this.getIpc();
    if (!ipc) return;
    this.ensureAckListener();
    // While the breaker is open we still attempt delivery on every write
    // (so the channel can recover as soon as the peer comes back), but we
    // suppress the per-entry error reporting that would otherwise spam the
    // console. A single "breaker open" diagnostic is emitted when the
    // breaker trips; individual failures inside the open window are silent.
    const breakerOpen = this.breakerOpenUntil > 0 && Date.now() < this.breakerOpenUntil;
    const id = `electron:${++ElectronIpcTransport.nextDeliveryId}`;
    try {
      let resolvePending: (() => void) | undefined;
      const pending = new Promise<void>((resolve) => {
        resolvePending = resolve;
      });
      this.pending.set(id, pending);
      this.pendingResolve.set(id, () => resolvePending?.());
      ipc.send(this.channel, { __lograilIpcEnvelope: true, id, entry });
      void pending;
      this.consecutiveFailures = 0;
      this.breakerOpenUntil = 0;
    } catch (err) {
      this.pending.delete(id);
      this.pendingResolve.delete(id);
      if (breakerOpen) {
        // Still failing while the breaker is open — extend the window so a
        // permanently-dead peer does not produce unbounded noise.
        this.breakerOpenUntil = Date.now() + ElectronIpcTransport.OPEN_MS;
        return;
      }
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= ElectronIpcTransport.BREAK_AFTER) {
        this.breakerOpenUntil = Date.now() + ElectronIpcTransport.OPEN_MS;
        this.consecutiveFailures = 0;
        this.onError?.(
          new Error(
            `electron-ipc: main process unreachable ${ElectronIpcTransport.BREAK_AFTER} times in a row; breaker open for ${ElectronIpcTransport.OPEN_MS}ms`,
          ),
          entry,
        );
      } else {
        RAW_CONSOLE_ERROR(`[lograil] ipc transport (${this.name}) send failed:`, err);
      }
    }
  }

  /** Send a cross-process level command to the main process. */
  sendLevelCommand(level: number): void {
    const ipc = this.getIpc();
    if (!ipc) return;
    const cmd: LogLevelCommand = { __lograilCmd: true, __lograilCmdType: 'setLevel', level };
    try {
      ipc.send(this.channel, cmd);
      this.consecutiveFailures = 0;
      this.breakerOpenUntil = 0;
    } catch {
      this.consecutiveFailures += 1;
      /* command loss is not fatal */
    }
  }

  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    const pending = Array.from(this.pending.values());
    await Promise.race([
      Promise.all(pending),
      new Promise<void>((resolve) => setTimeout(resolve, ElectronIpcTransport.DRAIN_MS)),
    ]);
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
/**
 * Subscriber entry tracked on globalThis so that multiple bundled copies of
 * this module (e.g. from node_modules hoisting or chunk splitting) share the
 * same registration set instead of each keeping their own independent one.
 */
interface _ElectronSubscriber {
  ingest: (entry: LogEntry) => void;
  onLevelCommand?: (level: number) => void;
}
interface _ElectronChannelState {
  subscribers: _ElectronSubscriber[];
  handler: (event: unknown, payload: unknown) => void;
}
const _STATE_ELECTRON = Symbol('lograil:electron-ipc:state');
function _getElectronState(): Map<string, _ElectronChannelState> {
  if (typeof globalThis !== 'undefined' && _STATE_ELECTRON in globalThis)
    return globalThis[_STATE_ELECTRON as unknown as keyof typeof globalThis] as Map<
      string,
      _ElectronChannelState
    >;
  const m = new Map<string, _ElectronChannelState>();
  if (typeof globalThis !== 'undefined')
    (globalThis as Record<symbol, Map<string, _ElectronChannelState>>)[_STATE_ELECTRON] = m;
  return m;
}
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
  // `electron` is only present in a main process; resolve it lazily.
  const ipcMain = getElectron().ipcMain;
  const stateMap = _getElectronState();
  let channelState = stateMap.get(channel);
  if (!channelState) {
    // First subscriber for this channel — attach a single IPC handler that
    // fans out to all registered subscribers.
    const subscribers: _ElectronSubscriber[] = [];
    const handler = (event: unknown, payload: unknown): void => {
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
        for (const sub of subscribers) {
          sub.onLevelCommand?.(normalizeLevel(data.level));
        }
        return;
      }
      const entry = data as LogEntry;
      for (const sub of subscribers) {
        // Copy-on-write: mark renderer-origin with a Symbol outside the
        // user-visible metadata, so formatters/transports never render it.
        const marked = { ...entry } as LogEntry & {
          [RENDERER_PROCESS_SYMBOL]: 'renderer';
        };
        marked[RENDERER_PROCESS_SYMBOL] = 'renderer';
        sub.ingest(marked);
      }
    };
    ipcMain.on(channel, handler);
    channelState = { subscribers, handler };
    stateMap.set(channel, channelState);
  }
  channelState.subscribers.push({ ingest, onLevelCommand });
  return () => {
    const idx = channelState.subscribers.findIndex(
      (s) => s.ingest === ingest && s.onLevelCommand === onLevelCommand,
    );
    if (idx !== -1) channelState.subscribers.splice(idx, 1);
    if (channelState.subscribers.length === 0) {
      stateMap.delete(channel);
      ipcMain.removeListener(channel, channelState.handler);
    }
  };
}
