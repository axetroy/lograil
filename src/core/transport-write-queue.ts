import type { LogEntry } from '../types.js';
import type { Transport } from '../transport/transport.js';
import { guardWithTimeout } from './write-timeout.js';

export class TransportWriteQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  constructor(
    private readonly writeTimeoutMs: number,
    private readonly reportError: (
      error: unknown,
      entry: LogEntry,
      handler?: Transport['onError'],
    ) => void,
  ) {}

  get depth(): number {
    return this.pending;
  }

  write(
    transport: Transport,
    entry: LogEntry,
    formatted: string,
    limit: number,
    onError?: Transport['onError'],
  ): void {
    if (limit > 0 && this.pending + 1 > limit) {
      transport.onOverflow?.(entry, this.pending + 1);
      this.reportError(new Error(`queue full (depth ${this.pending + 1} > ${limit})`), entry);
      return;
    }

    if (this.pending > 0) {
      void this.append(() => this.performWrite(transport, entry, formatted, onError));
      return;
    }

    const result = this.invokeWrite(transport, entry, formatted, onError);
    if (!result) return;

    void this.append(async () => {
      try {
        await guardWithTimeout(result, this.writeTimeoutMs);
      } catch (err) {
        this.reportError(err, entry, onError);
      }
    });
  }

  append(action: () => void | Promise<void>): Promise<void> {
    this.pending += 1;
    const task = this.tail.then(action);
    this.tail = task.then(
      () => undefined,
      () => undefined,
    );
    void task.then(
      () => this.finishTask(),
      () => this.finishTask(),
    );
    return this.tail;
  }

  drain(): Promise<void> {
    return this.tail;
  }

  private async performWrite(
    transport: Transport,
    entry: LogEntry,
    formatted: string,
    onError?: Transport['onError'],
  ): Promise<void> {
    const result = this.invokeWrite(transport, entry, formatted, onError);
    if (!result) return;
    try {
      await guardWithTimeout(result, this.writeTimeoutMs);
    } catch (err) {
      this.reportError(err, entry, onError);
    }
  }

  private invokeWrite(
    transport: Transport,
    entry: LogEntry,
    formatted: string,
    onError?: Transport['onError'],
  ): Promise<void> | undefined {
    try {
      const result = transport.write(entry, formatted);
      if (result && typeof (result as Promise<void>).then === 'function') {
        return Promise.resolve(result);
      }
    } catch (err) {
      this.reportError(err, entry, onError);
    }
    return undefined;
  }

  private finishTask(): void {
    this.pending -= 1;
  }
}
