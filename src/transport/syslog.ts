import type { LogEntry } from '../types.js';
import type { Formatter } from '../pipeline/formatter.js';
import { createLineFormatter } from '../pipeline/formatter.js';
import type { Transport } from './transport.js';
import { levelToSyslogPriority } from './os-native.js';
import { execFile, osPlatform, sendUdpDatagram } from '../shims/index.js';
import { CircuitBreaker, RAW_CONSOLE_ERROR } from './infrastructure.js';

/**
 * RFC 5424 facility number. The transport prefixes each message with the
 * syslog PRI byte so a `syslog-ng` / `rsyslog` pipeline can route it.
 */
const DEFAULT_FACILITY = 3; // LOG_DAEMON

export interface SyslogTransportOptions {
  name?: string;
  formatter?: Formatter;
  /**
   * RFC 5424 facility number. Default `3` (daemon).
   */
  facility?: number;
  /**
   * How the record is delivered.
   * - `'local'` (default): spawn `logger -t <tag> -p <priority>` once per
   *   write. The `logger` binary ships on every BSD and Linux system that
   *   installs `syslog-ng` / `rsyslog`. Best default.
   * - `'udp'`: send a raw `<pri>timestamp host tag: msg` datagram to
   *   `host:port` over UDP. Requires no binary; useful when the target is a
   *   network syslog server.
   */
  protocol?: 'local' | 'udp';
  /** Host for UDP mode. Default `localhost`. */
  host?: string;
  /** Port for UDP mode. Default `514`. */
  port?: number;
  /** Tag passed to `logger -t`. Default the transport name. */
  tag?: string;
  /**
   * Path to the `logger` binary. Auto-detects from `PATH` when omitted.
   * Override for non-standard installs.
   */
  loggerPath?: string;
}

/**
 * Writes log entries to the operating system's syslog via the `logger`
 * utility (Unix: `logger` on BSD / Linux). On platforms without a syslog
 * socket or where the `logger` binary is unavailable, the transport reports
 * each write through {@link Transport.onError} and remains non-destructive.
 *
 * The transport is **best-effort**: a missing binary or closed socket is
 * bounded by a circuit-breaker pattern (same as the IPC transports) so a
 * broken sink cannot spam the console.
 *
 * Importable everywhere — it never throws at module load. The write path
 * detects platform availability at first use.
 */
export class SyslogTransport implements Transport {
  readonly name: string;
  readonly formatter: Formatter;
  /** Instance hook, set by the user after construction. */
  onError?: (err: unknown, entry: LogEntry) => void;

  private facility: number;
  private protocol: 'local' | 'udp';
  private host: string;
  private port: number;
  private tag: string;
  private loggerPath: string;

  private static readonly BREAK_AFTER = 50;
  private static readonly OPEN_MS = 5_000;
  private readonly breaker: CircuitBreaker;

  constructor(options: SyslogTransportOptions = {}) {
    this.name = options.name ?? 'syslog';
    this.formatter = options.formatter ?? createLineFormatter();
    this.facility = options.facility ?? DEFAULT_FACILITY;
    this.protocol = options.protocol ?? 'local';
    this.host = options.host ?? 'localhost';
    this.port = options.port ?? 514;
    this.tag = options.tag ?? this.name;
    this.loggerPath = options.loggerPath ?? 'logger';
    this.breaker = new CircuitBreaker({
      label: `syslog transport (${this.name})`,
      breakAfter: SyslogTransport.BREAK_AFTER,
      openMs: SyslogTransport.OPEN_MS,
      onTrip: (err, entry) => this.onError?.(err, entry),
      onPreTrip: (err) =>
        RAW_CONSOLE_ERROR(`[lograil] syslog transport (${this.name}) write failed:`, err),
    });
  }

  private available(): boolean {
    if (this.protocol === 'udp') {
      return typeof sendUdpDatagram === 'function' && osPlatform() !== 'browser';
    }
    return typeof execFile === 'function' && osPlatform() !== 'browser';
  }

  /**
   * Deliver one entry. Returns a promise that settles when the OS command or
   * datagram completes, so the logger's core queue serializes writes and never
   * forks more than one process at a time.
   */
  write(entry: LogEntry, formatted: string): Promise<void> {
    if (!this.available()) {
      this.breaker.fail(new Error('syslog transport: not available on this platform'), entry, true);
      return Promise.resolve();
    }
    const pri = this.facility * 8 + levelToSyslogPriority(entry.levelName);
    const done = (err: unknown): void => this.onResult(err, entry);

    try {
      if (this.protocol === 'local') {
        // `logger -t <tag> -p <facility>.<priority> <message>`
        // (No `-s`: it's non-portable across BSD/POSIX variants.)
        return new Promise<void>((resolve) => {
          execFile(
            this.loggerPath,
            [
              '-t',
              this.tag,
              '-p',
              `${this.facility}.${levelToSyslogPriority(entry.levelName)}`,
              formatted,
            ],
            {},
            (err) => {
              done(err);
              resolve();
            },
          );
        });
      }
      // UDP: send a raw `<pri>timestamp host tag: msg` datagram via node:dgram.
      const ts = entry.time.replace('T', ' ').replace('Z', '');
      const line = `<${pri}>${ts} ${this.host} ${this.tag}: ${formatted}\n`;
      return new Promise<void>((resolve) => {
        sendUdpDatagram(this.host, this.port, line, (err) => {
          done(err);
          resolve();
        });
      });
    } catch (err) {
      done(err);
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
    /* No persistent resources to release; the logger utility is stateless. */
  }
}
