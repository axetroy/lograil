import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OtlpTransport } from '../src/transport/otlp.js';
import { LOG_LEVELS, type LogEntry } from '../src/types.js';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: 'OK' });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeEntry(message = 'msg'): LogEntry {
  return {
    level: LOG_LEVELS.info,
    levelName: 'info',
    message,
    args: [],
    timestamp: 1_700_000_000_000,
    time: '2023-11-14T22:13:20.000Z',
    context: {},
    metadata: {},
  };
}

describe('OtlpTransport batching and transport contract', () => {
  it('caps each POST at batchSize records when more entries are buffered', async () => {
    const t = new OtlpTransport({ batchSize: 2, maxRetries: 0 });
    for (let i = 0; i < 5; i++) t.write(makeEntry(`m${i}`), '');
    await t.flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const sizes = fetchMock.mock.calls.map((call) => {
      const body = JSON.parse(call[1].body as string);
      return body.resourceLogs[0].scopeLogs[0].logRecords.length as number;
    });
    expect(sizes).toEqual([2, 2, 1]);
  });

  it('implements Transport.onError(err, entry) using the configured error handler', () => {
    const errors: Array<[unknown, LogEntry]> = [];
    const t = new OtlpTransport({ onError: (err, entry) => errors.push([err, entry!]) });
    const entry = makeEntry();
    const boom = new Error('upstream failed');
    t.onError?.(boom, entry);
    expect(errors).toEqual([[boom, entry]]);
  });
});
