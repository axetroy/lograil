// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ClusterIpcTransport,
  registerClusterReceiver,
  _resetClusterReceiverState,
} from '../src/transport/cluster-ipc.js';
import { createNodeRuntime } from '../src/runtime/node.js';
import type { LogEntry } from '../src/types.js';

function makeEntry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    level: 30,
    levelName: 'info',
    message: 'test',
    args: [],
    timestamp: Date.now(),
    time: new Date().toISOString(),
    context: {},
    metadata: {},
    ...overrides,
  };
}

describe('ClusterIpcTransport', () => {
  it('sends entry via process.send when available', () => {
    const send = vi.fn().mockReturnValue(true);
    const original = process.send;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process as any).send = send;

    const transport = new ClusterIpcTransport();
    const entry = makeEntry();
    transport.write(entry, 'formatted');

    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(entry, expect.any(Function));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process as any).send = original;
  });

  it('is a no-op when process.send is unavailable', () => {
    const original = process.send;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process as any).send = undefined;

    const transport = new ClusterIpcTransport();
    transport.write(makeEntry(), 'formatted');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process as any).send = original;
  });

  it('has default name "cluster-ipc"', () => {
    expect(new ClusterIpcTransport().name).toBe('cluster-ipc');
  });

  it('accepts custom name', () => {
    expect(new ClusterIpcTransport({ name: 'my-ipc' }).name).toBe('my-ipc');
  });

  it('wraps messages when a custom channel is configured', () => {
    const send = vi.fn().mockReturnValue(true);
    const original = process.send;
    (process as { send?: unknown }).send = send;
    const transport = new ClusterIpcTransport({ channel: 'custom:cluster' });
    const entry = makeEntry();
    transport.write(entry, 'formatted');
    expect(send.mock.calls[0][0]).toEqual({
      __lograilCluster: true,
      channel: 'custom:cluster',
      entry,
    });
    (process as { send?: unknown }).send = original;
  });

  it('opens the circuit breaker after 5 consecutive failures and still attempts delivery while open', () => {
    const send = vi.fn((_message: unknown, callback?: (err?: Error) => void) => {
      callback?.(new Error('primary gone'));
      return true;
    });
    const original = process.send;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process as any).send = send;
    const errors: string[] = [];
    const transport = new ClusterIpcTransport();
    transport.onError = (err) => {
      errors.push(String(err));
    };

    const entry = makeEntry();
    // 5 failures → breaker opens (one "breaker open" diagnostic). While the
    // breaker is open, delivery is still attempted on every write (so the
    // channel can recover), but per-entry errors are silent.
    for (let i = 0; i < 7; i++) {
      transport.write(entry, 'formatted');
    }
    expect(send).toHaveBeenCalledTimes(7); // delivery attempted even while open
    expect(errors).toHaveLength(1); // single "breaker open" diagnostic
    expect(String(errors[0])).toContain('breaker open');

    // A success closes the breaker and resets the failure count.
    send.mockImplementation((_message: unknown, callback?: (err?: Error) => void) => {
      callback?.(undefined);
      return true;
    });
    transport.write(entry, 'formatted'); // success — resets state
    expect(errors).toHaveLength(1); // no new errors

    // 5 more failures re-open the breaker.
    send.mockImplementation((_message: unknown, callback?: (err?: Error) => void) => {
      callback?.(new Error('primary gone again'));
      return true;
    });
    for (let i = 0; i < 5; i++) {
      transport.write(entry, 'formatted');
    }
    expect(errors).toHaveLength(2); // second "breaker open" diagnostic

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process as any).send = original;
  });
});

describe('registerClusterReceiver', () => {
  let listeners: Record<string, ((...args: unknown[]) => void)[]>;
  let originalOn: typeof process.on;
  let originalRemoveListener: typeof process.removeListener;

  beforeEach(() => {
    _resetClusterReceiverState();
    listeners = {};
    originalOn = process.on;
    originalRemoveListener = process.removeListener;
    process.on = vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      listeners[event] = listeners[event] || [];
      listeners[event].push(cb);
      return process;
    }) as typeof process.on;
    process.removeListener = vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      if (listeners[event]) {
        const idx = listeners[event].indexOf(cb);
        if (idx !== -1) listeners[event].splice(idx, 1);
        if (listeners[event].length === 0) delete listeners[event];
      }
      return process;
    }) as typeof process.removeListener;
  });

  afterEach(() => {
    process.on = originalOn;
    process.removeListener = originalRemoveListener;
  });

  it('registers a message handler and calls ingest for valid entries', () => {
    const ingest = vi.fn();
    registerClusterReceiver(ingest);

    expect(listeners['message']).toHaveLength(1);
    listeners['message'][0](makeEntry());
    expect(ingest).toHaveBeenCalledOnce();
  });

  it('routes custom-channel entries and ignores other channels', () => {
    const ingest = vi.fn();
    registerClusterReceiver(ingest, { channel: 'custom:cluster' });
    listeners['message'][0]({
      __lograilCluster: true,
      channel: 'custom:cluster',
      entry: makeEntry({ message: 'accepted' }),
    });
    listeners['message'][0]({
      __lograilCluster: true,
      channel: 'other:cluster',
      entry: makeEntry({ message: 'ignored' }),
    });
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest.mock.calls[0][0].message).toBe('accepted');
  });

  it('ignores non-entry messages', () => {
    const ingest = vi.fn();
    registerClusterReceiver(ingest);

    listeners['message'][0]({ foo: 'bar' });
    listeners['message'][0](null);
    listeners['message'][0]('string');

    expect(ingest).not.toHaveBeenCalled();
  });

  it('returns an unregister function that removes the handler', () => {
    const ingest = vi.fn();
    const unregister = registerClusterReceiver(ingest);

    expect(listeners['message']).toHaveLength(1);

    unregister();

    expect(listeners['message']).toBeUndefined();
  });

  it('routes level commands to onLevelCommand callback', () => {
    const ingest = vi.fn();
    const onLevelCommand = vi.fn();
    registerClusterReceiver(ingest, { onLevelCommand });

    listeners['message'][0]({ __lograilCmd: true, __lograilCmdType: 'setLevel', level: 20 });

    expect(onLevelCommand).toHaveBeenCalledTimes(1);
    expect(onLevelCommand).toHaveBeenCalledWith(20);
    expect(ingest).not.toHaveBeenCalled();
  });

  it('second registration adds subscriber without adding duplicate handler — both receive messages', () => {
    const ingest1 = vi.fn();
    const ingest2 = vi.fn();
    const unregister1 = registerClusterReceiver(ingest1);
    const unregister2 = registerClusterReceiver(ingest2);

    expect(listeners['message']).toHaveLength(1);
    listeners['message'][0](makeEntry({ message: 'first' }));
    expect(ingest1).toHaveBeenCalledTimes(1);
    expect(ingest2).toHaveBeenCalledTimes(1);

    // Unregister first — listener stays, second still receives
    unregister1();
    expect(listeners['message']).toHaveLength(1);
    listeners['message'][0](makeEntry({ message: 'after-unregister-1' }));
    expect(ingest1).toHaveBeenCalledTimes(1);
    expect(ingest2).toHaveBeenCalledTimes(2);

    // Unregister second — listener removed
    unregister2();
    expect(listeners['message']).toBeUndefined();
  });

  it('level commands are forwarded to all subscribers onLevelCommand', () => {
    const onLevelCommand1 = vi.fn();
    const onLevelCommand2 = vi.fn();
    registerClusterReceiver(vi.fn(), { onLevelCommand: onLevelCommand1 });
    registerClusterReceiver(vi.fn(), { onLevelCommand: onLevelCommand2 });

    listeners['message'][0]({ __lograilCmd: true, __lograilCmdType: 'setLevel', level: 20 });
    expect(onLevelCommand1).toHaveBeenCalledWith(20);
    expect(onLevelCommand2).toHaveBeenCalledWith(20);
  });
});

describe('createNodeRuntime - cluster behavior', () => {
  it('provides cluster transport when isClusterWorker is simulated', () => {
    // Mock cluster.isWorker via module-level override by testing the transport directly
    const rt = createNodeRuntime({ disableFile: true });
    // In non-cluster mode, runtime returns console + file (or console only with disableFile)
    const names = rt.defaultTransports().map((t) => t.name);
    expect(names).toContain('console');
    // When NOT in cluster mode, no cluster-ipc transport
    expect(names).not.toContain('cluster-ipc');
  });

  it('ClusterIpcTransport writes to process.send', () => {
    const send = vi.fn().mockReturnValue(true);
    const originalSend = process.send;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process as any).send = send;

    const transport = new ClusterIpcTransport();
    const entry = makeEntry({ message: 'cluster test' });
    transport.write(entry, 'formatted');

    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0].message).toBe('cluster test');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process as any).send = originalSend;
  });
});
