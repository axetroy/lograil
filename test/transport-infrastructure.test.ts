import { describe, it, expect, vi } from 'vitest';
import type { LogEntry } from '../src/types.js';
import {
  ChannelRegistry,
  CircuitBreaker,
  RAW_CONSOLE_ERROR,
  createGlobalState,
  removeSubscriber,
} from '../src/transport/infrastructure.js';

function entry(message = 'test'): LogEntry {
  return {
    level: 30,
    levelName: 'info',
    message,
    args: [],
    timestamp: 0,
    time: '',
    context: {},
    metadata: {},
  };
}

describe('RAW_CONSOLE_ERROR', () => {
  it('keeps the original console.error even after console.error is replaced', () => {
    const original = console.error;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      RAW_CONSOLE_ERROR('diagnostic');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      console.error = original;
    }
  });
});

describe('CircuitBreaker', () => {
  it('reports sub-threshold failures, trips once, and stays silent while open', () => {
    const onTrip = vi.fn();
    const onPreTrip = vi.fn();
    const breaker = new CircuitBreaker({
      label: 'test-sink',
      breakAfter: 3,
      openMs: 1000,
      onTrip,
      onPreTrip,
    });
    const e = entry();

    breaker.fail(new Error('one'), e);
    breaker.fail(new Error('two'), e);
    expect(onPreTrip).toHaveBeenCalledTimes(2);
    expect(onTrip).not.toHaveBeenCalled();
    expect(breaker.isOpen).toBe(false);

    breaker.fail(new Error('three'), e);
    expect(onTrip).toHaveBeenCalledTimes(1);
    expect(breaker.isOpen).toBe(true);

    breaker.fail(new Error('four'), e);
    expect(onTrip).toHaveBeenCalledTimes(1);
    expect(onPreTrip).toHaveBeenCalledTimes(2);
  });

  it('closes on reset and after the open window expires', () => {
    vi.useFakeTimers();
    try {
      const onTrip = vi.fn();
      const breaker = new CircuitBreaker({
        label: 'test-sink',
        breakAfter: 2,
        openMs: 500,
        onTrip,
        onPreTrip: () => undefined,
      });
      breaker.fail(new Error('a'), entry());
      breaker.fail(new Error('b'), entry());
      expect(breaker.isOpen).toBe(true);
      vi.advanceTimersByTime(501);
      expect(breaker.isOpen).toBe(false);
      breaker.reset();
      expect(breaker.isOpen).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('suppresses sub-threshold diagnostics when silent is set', () => {
    const onTrip = vi.fn();
    const onPreTrip = vi.fn();
    const breaker = new CircuitBreaker({
      label: 'test-sink',
      breakAfter: 2,
      openMs: 1000,
      onTrip,
      onPreTrip,
    });
    breaker.fail(new Error('unavailable'), entry(), true);
    expect(onPreTrip).not.toHaveBeenCalled();
    breaker.fail(new Error('unavailable'), entry(), true);
    expect(onTrip).toHaveBeenCalledTimes(1);
  });

  it('tracks async failure events via recordFailure', () => {
    const onTrip = vi.fn();
    const breaker = new CircuitBreaker({
      label: 'test-sink',
      breakAfter: 2,
      openMs: 1000,
      onTrip,
      onPreTrip: () => undefined,
    });
    breaker.recordFailure();
    breaker.fail(new Error('boom'), entry());
    expect(onTrip).toHaveBeenCalledTimes(1);
  });
});

describe('global subscriber helpers', () => {
  it('shares a global state map by symbol', () => {
    const sym = Symbol('lograil:test:global-state');
    const a = createGlobalState<string, number>(sym);
    a.set('k', 1);
    expect(createGlobalState<string, number>(sym)).toBe(a);
    expect(a.get('k')).toBe(1);
  });

  it('removes only the matching subscriber and returns the remaining count', () => {
    const first = { ingest: () => undefined };
    const second = { ingest: () => undefined };
    const subs = [first, second];
    expect(removeSubscriber(subs, (s) => s === first)).toBe(1);
    expect(subs).toEqual([second]);
  });

  it('attaches one host listener per key and detaches when the last subscriber leaves', () => {
    const attach = vi.fn();
    const detach = vi.fn();
    const registry = new ChannelRegistry<string, string, () => void>(
      Symbol('lograil:test:channel'),
      attach,
      detach,
    );
    const handler = () => undefined;
    const a = { ingest: vi.fn() };
    const b = { ingest: vi.fn() };
    const unsubA = registry.subscribe('ch', a, () => handler);
    const unsubB = registry.subscribe('ch', b, () => handler);
    expect(attach).toHaveBeenCalledTimes(1);
    unsubA();
    expect(detach).not.toHaveBeenCalled();
    unsubB();
    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith('ch', handler);
    registry.clear();
  });
});
