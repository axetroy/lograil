import { describe, it, expect, vi } from 'vitest';
import { Logger } from '../src/core/logger.js';
import { createJsonFormatter } from '../src/pipeline/formatter.js';
import { createRedactProcessor } from '../src/pipeline/processor.js';
import { AsyncIntercept, PluginManager } from '../src/plugin/manager.js';
import { createContextStore, EMPTY_RECORD } from '../src/context/context.js';
import { hasPrintfSpecifier } from '../src/core/printf.js';
import type { LogEntry } from '../src/types.js';
import type { RuntimeAdapter } from '../src/runtime/index.js';
import type { Plugin } from '../src/plugin/plugin.js';
import type { Transport } from '../src/transport/transport.js';

const runtime: RuntimeAdapter = {
  name: 'node',
  now: () => 1,
  pid: () => 1,
  hasFileSystem: () => false,
  defaultTransports: () => [],
};

function entry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    level: 4,
    levelName: 'info',
    message: 'hello',
    args: [],
    timestamp: 1,
    time: '1970-01-01T00:00:00.001Z',
    scope: undefined,
    pid: 1,
    context: {},
    metadata: {},
    error: undefined,
    ...overrides,
  };
}

function capture() {
  const written: LogEntry[] = [];
  const formatted: string[] = [];
  const transport: Transport = {
    name: 'capture',
    write(e, f) {
      written.push(e);
      formatted.push(f);
    },
  };
  const logger = new Logger({ runtime, transports: [transport] });
  return { logger, written, formatted, transport };
}

describe('dedup default redaction (pipeline version guard)', () => {
  it('still redacts secrets in args and context without the second pass', () => {
    const { logger, written } = capture();
    logger.info('login', { password: 's3cret', nested: { apiKey: 'k' } });
    logger.setContext('sessionId', 'sid');
    logger.info('again');
    expect(written[0].args[0]).toEqual({
      password: '[REDACTED]',
      nested: { apiKey: '[REDACTED]' },
    });
    expect(written[1].context.sessionId).toBe('[REDACTED]');
  });

  it('redacts secrets injected by a processor added after construction', () => {
    const { logger, written } = capture();
    logger.getPipeline().addProcessor((e) => ({
      ...e,
      args: [...e.args, { token: 'late-secret' }],
    }));
    logger.info('hi');
    expect(written[0].args[0]).toEqual({ token: '[REDACTED]' });
  });

  it('redacts secrets injected by a plugin onEntry', async () => {
    const { logger, written } = capture();
    await logger.use({
      name: 'inject',
      onEntry(e) {
        return { ...e, metadata: { ...e.metadata, password: 'plugin-secret' } };
      },
    });
    logger.info('hi');
    await logger.flush();
    expect(written[0].metadata.password).toBe('[REDACTED]');
  });
});

describe('synchronous plugin interception fast path', () => {
  it('runs sync, async, sync hooks in order without repeating earlier hooks', async () => {
    const calls: string[] = [];
    const manager = new PluginManager({
      addTransport: () => {},
      removeTransport: () => {},
      pipeline: new Logger({ runtime }).getPipeline(),
      use: async () => {},
      unregisterPlugin: () => {},
      logger: new Logger({ runtime }),
    });
    await manager.register({
      name: 'first',
      onEntry(e) {
        calls.push('first');
        return { ...e, metadata: { ...e.metadata, first: true } };
      },
    });
    await manager.register({
      name: 'second',
      onEntry(e) {
        calls.push('second');
        return Promise.resolve({ ...e, metadata: { ...e.metadata, second: true } });
      },
    });
    await manager.register({
      name: 'third',
      onEntry(e) {
        calls.push('third');
        return { ...e, metadata: { ...e.metadata, third: true } };
      },
    });

    const sync = manager.interceptSync(entry());
    expect(sync).toBeInstanceOf(AsyncIntercept);
    const out = await (sync as AsyncIntercept).promise;
    expect(calls).toEqual(['first', 'second', 'third']);
    expect(out?.metadata).toEqual({ first: true, second: true, third: true });
  });

  it('returns the entry directly when all hooks are synchronous', async () => {
    const manager = new PluginManager({
      addTransport: () => {},
      removeTransport: () => {},
      pipeline: new Logger({ runtime }).getPipeline(),
      use: async () => {},
      unregisterPlugin: () => {},
      logger: new Logger({ runtime }),
    });
    await manager.register({ name: 'sync', onEntry: (e) => ({ ...e, message: 'changed' }) });

    const result = manager.interceptSync(entry());
    expect(result).not.toBeInstanceOf(AsyncIntercept);
    expect((result as LogEntry).message).toBe('changed');
    // Promise-based API remains compatible.
    expect((await manager.intercept(entry()))?.message).toBe('changed');
  });

  it('keeps the last good entry when a sync hook throws or drops', async () => {
    const errors: string[] = [];
    const t = capture();
    const l = new Logger({
      runtime,
      transports: [t.transport],
      onError: (_err, info) => errors.push(info.source ?? ''),
    });
    await l.use({
      name: 'bad',
      onEntry(e) {
        e.message = 'mutated';
        throw new Error('boom');
      },
    });
    l.info('original');
    await l.flush();
    expect(t.written).toHaveLength(1);
    expect(t.written[0].message).toBe('original');
    expect(errors).toEqual(['bad']);

    const onError = vi.fn();
    const l2 = new Logger({ runtime, transports: [t.transport], onError });
    await l2.use({ name: 'drop', onEntry: () => null });
    await l2.use({ name: 'later', onEntry: (e) => ({ ...e, message: 'should not run' }) });
    l2.info('dropped');
    await l2.flush();
    expect(t.written).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('handles a rejected async hook without losing the entry', async () => {
    const onError = vi.fn();
    const t = capture();
    const l = new Logger({ runtime, transports: [t.transport], onError });
    const plugin: Plugin = {
      name: 'rejecter',
      onEntry: () => Promise.reject(new Error('async boom')),
    };
    await l.use(plugin);
    l.info('kept');
    await l.flush();
    expect(t.written.map((e) => e.message)).toEqual(['kept']);
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ source: 'rejecter' }),
    );
  });
});

describe('redaction fast detector', () => {
  it('matches custom bare keys including uppercase and non-ASCII first letters', () => {
    const redact = createRedactProcessor(['mysecret', '口令']);
    const e = redact(
      entry({
        args: [{ MYSECRET: 'a', nested: { 口令: 'b' }, short: 'x', a: 1 }],
      }),
    );
    expect(e.args[0]).toEqual({
      MYSECRET: '[REDACTED]',
      nested: { 口令: '[REDACTED]' },
      short: 'x',
      a: 1,
    });
  });

  it('handles cycles, Map, Set and Error causes', () => {
    const redact = createRedactProcessor();
    const cyclic: Record<string, unknown> = { ok: 1, token: 'secret' };
    cyclic.self = cyclic;
    const err = new Error('outer', { cause: new Error('inner') });
    const e = redact(
      entry({
        args: [cyclic, new Map([['apiKey', 'k']]), new Set(['v'])],
        error: err,
      }),
    );
    expect((e.args[0] as Record<string, unknown>).token).toBe('[REDACTED]');
    expect((e.args[0] as Record<string, unknown>).self).toBe(e.args[0]);
    expect(e.args[1]).toBeInstanceOf(Map);
    expect(e.args[2]).toBeInstanceOf(Set);
    expect(e.error).toBeInstanceOf(Error);
    expect((e.error as Error).message).toBe('outer');
  });

  it('preserves dotted / wildcard path specs', () => {
    const redact = createRedactProcessor(['user.password']);
    const e = redact(
      entry({ args: [{ user: { password: 'hide', name: 'bob' }, password: 'keep' }] }),
    );
    expect(e.args[0]).toEqual({ user: { password: '[REDACTED]', name: 'bob' }, password: 'keep' });
  });
});

describe('safeStringify / isPlainJsonable fast path', () => {
  const fmt = createJsonFormatter();
  it('handles circular plain objects without throwing', () => {
    const obj: Record<string, unknown> = { ok: true };
    obj.self = obj;
    expect(JSON.parse(fmt(entry({ args: [obj] }))).args[0]).toEqual({
      ok: true,
      self: '[Circular]',
    });
  });

  it('handles special values via the replacer fallback', () => {
    const parsed = JSON.parse(
      fmt(
        entry({
          args: [
            BigInt(42),
            new Date('2020-01-01T00:00:00.000Z'),
            new Uint8Array([1, 2]),
            () => 0,
            new Map([['k', 'v']]),
            new Set(['x']),
          ],
        }),
      ),
    );
    expect(parsed.args).toEqual([
      '42n',
      '2020-01-01T00:00:00.000Z',
      { '0': 1, '1': 2 },
      '[Function: anonymous]',
      { __type: 'Map', entries: [['k', 'v']] },
      { __type: 'Set', values: ['x'] },
    ]);
  });

  it('serializes shared (non-circular) references natively', () => {
    const shared = { id: 1 };
    expect(JSON.parse(fmt(entry({ args: [shared, shared] }))).args).toEqual([{ id: 1 }, { id: 1 }]);
  });
});

describe('formatter caching and needsFormatted', () => {
  it('formats only once when multiple transports share the pipeline formatter', () => {
    const formatter = vi.fn(() => 'line');
    const t1: Transport = { name: 't1', write: vi.fn() };
    const t2: Transport = { name: 't2', write: vi.fn() };
    const logger = new Logger({
      runtime,
      transports: [t1, t2],
      pipeline: { formatter },
    });
    logger.info('hi');
    expect(formatter).toHaveBeenCalledTimes(1);
    expect(t1.write).toHaveBeenCalledWith(expect.any(Object), 'line');
    expect(t2.write).toHaveBeenCalledWith(expect.any(Object), 'line');
  });

  it('skips formatting for transports with needsFormatted: false', () => {
    const formatter = vi.fn(() => 'line');
    const t: Transport = { name: 'structured', needsFormatted: false, write: vi.fn() };
    const logger = new Logger({
      runtime,
      transports: [t],
      pipeline: { formatter },
    });
    logger.info('hi');
    expect(formatter).not.toHaveBeenCalled();
    expect(t.write).toHaveBeenCalledWith(expect.any(Object), '');
  });

  it('uses per-transport formatters independently and preserves error reporting', () => {
    const errors: string[] = [];
    const failing = vi.fn(() => {
      throw new Error('fmtfail');
    });
    const t: Transport = { name: 't1', formatter: failing, write: vi.fn() };
    const logger = new Logger({
      runtime,
      transports: [t, { name: 't2', formatter: failing, write: vi.fn() }],
      onError: (_err, info) => errors.push(info.phase),
    });
    logger.info('hi');
    expect(failing).toHaveBeenCalledTimes(1);
    expect(errors).toEqual(['formatter', 'formatter']);
  });
});

describe('ContextStore frozen snapshot', () => {
  it('returns a stable frozen snapshot and invalidates it on mutation', () => {
    const store = createContextStore({ user: 'alice' });
    const first = store.get();
    expect(Object.isFrozen(first)).toBe(true);
    expect(store.get()).toBe(first);

    store.set('tenant', 'acme');
    const second = store.get();
    expect(second).not.toBe(first);
    expect(first).toEqual({ user: 'alice' });
    expect(second).toEqual({ user: 'alice', tenant: 'acme' });

    store.merge({ role: 'admin' });
    expect(store.get()).toEqual({ user: 'alice', tenant: 'acme', role: 'admin' });
    expect(second).toEqual({ user: 'alice', tenant: 'acme' });

    store.delete('tenant');
    store.clear();
    expect(store.get()).toBe(EMPTY_RECORD);
  });

  it('child stores inherit values without sharing the snapshot', () => {
    const parent = createContextStore({ requestId: 'r1' });
    const child = parent.child();
    child.set('userId', 42);
    expect(parent.get()).toEqual({ requestId: 'r1' });
    expect(child.get()).toEqual({ requestId: 'r1', userId: 42 });
  });
});

describe('printf specifier fast gate', () => {
  it('skips the regex when no percent sign is present', () => {
    expect(hasPrintfSpecifier('plain message')).toBe(false);
    expect(hasPrintfSpecifier('100% done')).toBe(false);
    expect(hasPrintfSpecifier('user %s')).toBe(true);
    expect(hasPrintfSpecifier('100%%')).toBe(true);
  });
});
