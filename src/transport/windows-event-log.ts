import type { LogEntry } from '../types.js';
import type { Formatter } from '../pipeline/formatter.js';
import { createLineFormatter } from '../pipeline/formatter.js';
import type { Transport } from './transport.js';
import { execFile, osPlatform } from '../shims/index.js';
import { CircuitBreaker, RAW_CONSOLE_ERROR } from './infrastructure.js';

export interface WindowsEventLogTransportOptions {
  name?: string;
  formatter?: Formatter;
  /**
   * Event Log name (e.g. `Application`, `System`, or a custom log created via
   * `wevtutil`). Default is the transport name.
   */
  log?: string;
  /**
   * Source / provider string recorded with the event. Default the transport name.
   * Must be registered on the system for custom logs.
   */
  source?: string;
  /**
   * Event ID assigned to the record. Default `1`.
   * You can override per-entry by setting `entry.metadata.wevtid` to a number.
   */
  eventId?: number;
}

/**
 * Writes log entries to the Windows Event Log via `eventcreate.exe` (built into
 * Windows Vista / 7 / Server 2008 and later). On non-Windows platforms or in
 * browser builds the transport is importable but each write is reported through
 * {@link Transport.onError} — bounded by a circuit breaker so a broken sink
 * cannot spam the console.
 *
 * **Custom event sources**: for a custom `source`, the Windows event system
 * requires the source to be registered under `HKLM\SOFTWARE\Microsoft\Windows
 * \CurrentVersion\EventLog\<log>` first. The transport will surface the
 * error via `onError` until the source exists.
 *
 * **Permissions**: writing to `Application` or `System` logs requires
 * administrative privileges. Without them the writes will fail silently
 * (reported once per breaker window).
 */
export class WindowsEventLogTransport implements Transport {
  readonly name: string;
  readonly formatter: Formatter;
  /** Instance hook, set by the user after construction. */
  onError?: (err: unknown, entry: LogEntry) => void;

  private log: string;
  private source: string;
  private eventId: number;

  private static readonly BREAK_AFTER = 10;
  private static readonly OPEN_MS = 5_000;
  private readonly breaker: CircuitBreaker;

  constructor(options: WindowsEventLogTransportOptions = {}) {
    this.name = options.name ?? 'windows-event-log';
    this.formatter = options.formatter ?? createLineFormatter();
    this.log = options.log ?? this.name;
    this.source = options.source ?? this.name;
    this.eventId = options.eventId ?? 1;
    this.breaker = new CircuitBreaker({
      label: `windows-event-log transport (${this.name})`,
      breakAfter: WindowsEventLogTransport.BREAK_AFTER,
      openMs: WindowsEventLogTransport.OPEN_MS,
      onTrip: (err, entry) => this.onError?.(err, entry),
      onPreTrip: (err) =>
        RAW_CONSOLE_ERROR(
          `[lograil] windows-event-log transport (${this.name}) write failed:`,
          err,
        ),
    });
  }

  private available(): boolean {
    return typeof execFile === 'function' && osPlatform() === 'win32';
  }

  /** Deliver one entry; returning a promise lets the core queue serialize spawns. */
  write(entry: LogEntry, formatted: string): Promise<void> {
    if (!this.available()) {
      this.breaker.fail(
        new Error('windows-event-log transport: not available on this platform'),
        entry,
        true,
      );
      return Promise.resolve();
    }
    const id =
      typeof entry.metadata?.wevtid === 'number' ? (entry.metadata.wevtid as number) : this.eventId;
    // `eventcreate /t <type> /l <log> /so <source> /d <data> /id <id>`
    // -t is "error" or "information" (Windows Event Log type)
    // -so is the source string
    // -d is the message body
    const type =
      entry.levelName === 'error' || entry.levelName === 'fatal' ? 'error' : 'information';
    try {
      return new Promise<void>((resolve) => {
        execFile(
          'eventcreate.exe',
          ['/t', type, '/l', this.log, '/so', this.source, '/d', formatted, '/id', String(id)],
          {},
          (err) => {
            this.onResult(err, entry);
            resolve();
          },
        );
      });
    } catch (err) {
      this.onResult(err, entry);
      return Promise.resolve();
    }
  }

  private onResult(err: unknown, entry: LogEntry): void {
    if (!err) {
      this.breaker.reset();
      return;
    }
    this.breaker.fail(err instanceof Error ? err : new Error(String(err)), entry);
  }

  close(): void {
    /* No persistent resources to release; eventcreate is stateless. */
  }
}
