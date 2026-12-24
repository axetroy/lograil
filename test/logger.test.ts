import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '../src/core/index.js';
import type { LogEntry } from '../src/types.js';
import type { Transport } from '../src/transport/transport.js';
import { createLineFormatter } from '../src/pipeline/formatter.js';
class MemoryTransport implements Transport {
  readonly name = 'memory';
  entries: LogEntry[] = [];
  lines: string[] = [];
  formatter = createLineFormatter();
  sendLevelCommand?: (level: number) => void;

  write(entry: LogEntry, formatted: string): void {
    this.entries.push(entry);
    this.lines.push(formatted);
  }
}

describe('Logger', () => {
  beforeEach(() => {
    vi.spyOn(process, 'on').mockImplementation(() => process);
  });
  afterEach(() => vi.restoreAllMocks());

  it('emits entries to transports', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'debug' });
    logger.info('hello', { a: 1 });
    logger.debug('dbg');
    await logger.flush();

    expect(t.entries).toHaveLength(2);
    expect(t.entries[0].message).toBe('hello');
    expect(t.entries[0].context).toEqual({});
    expect(t.lines[0]).toContain('INFO');
  });

  it('respects the configured level', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'warn' });
    logger.info('skipped');
    logger.error('shown');
    await logger.flush();

    expect(t.entries).toHaveLength(1);
    expect(t.entries[0].levelName).toBe('error');
  });

  it('getLevel reflects the peer level set by a cross-process command', async () => {
    const t = new MemoryTransport();
    // Simulate a runtime that has attachReceiver and calls onLevelCommand.
    const runtime = {
      name: 'node' as const,
      now: () => 0,
      pid: () => undefined,
      hasFileSystem: () => false,
      defaultTransports: () => [t],
      attachReceiver: () => () => {},
    } as unknown as Logger['runtime'];
    const logger = new Logger({ transports: [t], level: 'info', runtime });
    logger.initialize();
    expect(logger.getLevel()).toBe(30); // info
    // Simulate a peer setting the level to debug (20) via onLevelCommand.
    runtime.onLevelCommand!(20);
    expect(logger.getLevel()).toBe(20); // debug
    // Local setLevel still wins (levelOverride takes precedence).
    logger.setLevel('warn');
    expect(logger.getLevel()).toBe(40);
  });

  it('getLevel falls back to local level when no peer has sent a command', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'warn' });
    expect(logger.getLevel()).toBe(40);
  });

  it('peerLevel is cleared on destroy', async () => {
    const t = new MemoryTransport();
    // Simulate a runtime that has attachReceiver and calls onLevelCommand.
    const runtime = {
      name: 'node' as const,
      now: () => 0,
      pid: () => undefined,
      hasFileSystem: () => false,
      defaultTransports: () => [t],
      attachReceiver: () => () => {},
    } as unknown as Logger['runtime'];
    const logger = new Logger({ transports: [t], level: 'info', runtime });
    logger.initialize();
    // Simulate a peer setting the level to debug (20) via onLevelCommand.
    runtime.onLevelCommand!(20);
    expect(logger.getLevel()).toBe(20);
    await logger.destroy();
    // After destroy, getLevel should fall back to the original local level.
    expect(logger.getLevel()).toBe(30);
  });

  it('attaches errors passed as the message', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'debug' });
    const err = new Error('boom');
    logger.error(err);
    await logger.flush();

    expect(t.entries[0].error).toBe(err);
    expect(t.entries[0].message).toBe('boom');
  });

  it('supports child loggers with scoped context', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'debug' });
    const child = logger.scope('sub', { requestId: 'r1' });
    child.info('hi');
    await logger.flush();

    expect(t.entries[0].scope).toBe('sub');
    expect(t.entries[0].context).toEqual({ requestId: 'r1' });
  });

  it('removes transports by name', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'debug' });
    logger.removeTransport('memory');
    logger.info('gone');
    await logger.flush();
    expect(t.entries).toHaveLength(0);
  });

  it('scope() without extra context still derives a scoped child', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'debug' });
    const child = logger.scope('svc');
    child.info('hi');
    await logger.flush();
    expect(t.entries[0].scope).toBe('svc');
    expect(t.entries[0].context).toEqual({});
  });

  it('setLevel accepts a numeric level', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'info' });
    logger.setLevel(50); // error
    logger.info('skipped');
    logger.error('shown');
    await logger.flush();
    expect(t.entries.map((e) => e.levelName)).toEqual(['error']);
  });

  it('redirectConsole routes console.* through the logger and restores', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'debug' });
    const restore = logger.redirectConsole();
    console.info('via-console');
    restore();
    console.info('after-restore');
    await logger.flush();
    // Only the redirected call reaches the transport; the restored one does not.
    expect(t.entries).toHaveLength(1);
    expect(t.entries[0].message).toBe('via-console');
  });

  it('does not emit after destroy()', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'debug' });
    await logger.destroy();
    logger.info('after destroy');
    await logger.flush();
    expect(t.entries).toHaveLength(0);
  });

  it('log is an alias for info', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'debug' });
    logger.log('hello', { a: 1 });
    await logger.flush();

    expect(t.entries).toHaveLength(1);
    expect(t.entries[0].message).toBe('hello');
    expect(t.entries[0].levelName).toBe('info');
    expect(t.lines[0]).toContain('INFO');
  });

  it('setOnLevelCommand wires the peer level callback', () => {
    const t = new MemoryTransport();
    // Custom runtime without attachReceiver so no onLevelCommand is auto-wired.
    const runtime = {
      name: 'node' as const,
      now: () => 0,
      pid: () => undefined,
      hasFileSystem: () => false,
      defaultTransports: () => [t],
    } as unknown as Logger['runtime'];
    const logger = new Logger({ transports: [t], level: 'info', runtime });
    const cb = vi.fn();
    logger.setOnLevelCommand(cb);
    expect(runtime.onLevelCommand).toBe(cb);
    // Simulate a peer sending a level command.
    runtime.onLevelCommand!(20);
    expect(cb).toHaveBeenCalledWith(20);
  });

  it('invokes a user-registered onLevelCommand callback on peer level commands', () => {
    let commandHandler: ((level: number) => void) | undefined;
    const runtime = {
      name: 'node' as const,
      now: () => 0,
      pid: () => undefined,
      hasFileSystem: () => false,
      defaultTransports: () => [],
      attachReceiver: (
        _ingest: (entry: unknown) => void,
        onLevelCommand?: (level: number) => void,
      ) => {
        commandHandler = onLevelCommand;
        return () => {};
      },
    } as unknown as Logger['runtime'];
    const logger = new Logger({ transports: [], runtime });
    const cb = vi.fn();
    logger.setOnLevelCommand(cb);
    logger.initialize();
    commandHandler?.(40);
    expect(cb).toHaveBeenCalledWith(40);
    expect(logger.getLevel()).toBe(40);
  });

  it('destroy() restores the console replaced by redirectConsole() (P0)', async () => {
    const t = new MemoryTransport();
    const logger = new Logger({ transports: [t], level: 'debug' });
    // Call redirectConsole but deliberately drop the returned restore function.
    logger.redirectConsole();
    // `console.log` now routes through the logger.
    console.log('captured-by-logger');
    // Destroy without ever calling the (lost) restore function.
    await logger.destroy();
    // The console must have been restored automatically: the transport should
    // have seen exactly one entry (the `console.log` above), and further
    // console.log calls must not be captured.
    console.log('after-destroy');
    await logger.flush();
    expect(t.entries).toHaveLength(1);
    expect(t.entries[0].message).toBe('captured-by-logger');
  });

  it('setLevel() does NOT auto-broadcast; broadcastLevelToPeers() does (P0-b)', async () => {
    const t = new MemoryTransport();
    const calls: number[] = [];
    t.sendLevelCommand = (level) => calls.push(level);
    const logger = new Logger({ transports: [t], level: 'info' });
    // Local setLevel must not touch peers — a peer keeps its own level.
    logger.setLevel('debug');
    expect(calls).toEqual([]);
    // Explicit broadcast pushes the current level to every sendLevelCommand
    // transport.
    logger.broadcastLevelToPeers();
    expect(calls).toEqual([20]);
    logger.setLevel('warn');
    logger.broadcastLevelToPeers();
    expect(calls).toEqual([20, 40]);
  });

  it('broadcastLevelToPeers() is a no-op on a child logger (P0-b)', async () => {
    const t = new MemoryTransport();
    const calls: number[] = [];
    t.sendLevelCommand = (level) => calls.push(level);
    const logger = new Logger({ transports: [t], level: 'info' });
    const child = logger.child();
    child.setLevel('debug'); // local override, no broadcast
    expect(calls).toEqual([]);
    child.broadcastLevelToPeers(); // children never own the IPC transports
    expect(calls).toEqual([]);
  });
});
