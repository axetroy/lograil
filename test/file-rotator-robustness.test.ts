import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trimBucketSeq, trimRing, SizeRotator } from '../src/transport/file-rotator.js';
import type { FileIo } from '../src/transport/file-rotator.js';
import type { LogEntry } from '../src/types.js';

const renameMock = vi.fn();
vi.mock('../src/shims/index.js', async (importOriginal) => {
  const orig = await importOriginal<object>();
  return { ...orig, rename: (...args: unknown[]) => renameMock(...args) };
});

function entry(): LogEntry {
  return {
    level: 30,
    levelName: 'info',
    message: 'x',
    args: [],
    timestamp: 0,
    time: '',
    context: {},
    metadata: {},
  };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lograil-rotator-'));
  renameMock.mockReset();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('file rotator robustness', () => {
  it('trimBucketSeq keeps the highest seq numerically when seq >= 10', async () => {
    const owned = new Set<string>();
    for (let i = 0; i <= 11; i++) {
      const name = `app.2026-12-24.${i}.log`;
      writeFileSync(join(dir, name), 'x');
      owned.add(name);
    }
    await trimBucketSeq(dir, 'app', 'log', '2026-12-24', 3, owned);
    expect([...owned].sort()).toEqual([
      'app.2026-12-24.10.log',
      'app.2026-12-24.11.log',
      'app.2026-12-24.9.log',
    ]);
    expect(existsSync(join(dir, 'app.2026-12-24.11.log'))).toBe(true);
    expect(existsSync(join(dir, 'app.2026-12-24.10.log'))).toBe(true);
  });

  it('trimRing protects the active custom-named file', async () => {
    const owned = new Set(['cus.0.log', 'cus.1.log']);
    writeFileSync(join(dir, 'cus.0.log'), 'x');
    writeFileSync(join(dir, 'cus.1.log'), 'x');
    await trimRing(dir, 'cus', 'log', 1, owned, undefined, undefined, join(dir, 'cus.1.log'));
    expect([...owned]).toEqual(['cus.1.log']);
    expect(existsSync(join(dir, 'cus.1.log'))).toBe(true);
  });

  it('SizeRotator reports unexpected rename errors via onError', async () => {
    writeFileSync(join(dir, 'app.log'), 'x'.repeat(200));
    renameMock.mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    const errors: unknown[] = [];
    const io: FileIo = {
      dir,
      ext: 'log',
      appName: 'app',
      closeHandle: async () => {},
      getActiveSize: async () => 200,
      bufferedBytes: () => 0,
      owned: new Set(['app.log']),
      onError: (_level, msg, cause) => errors.push(`${msg} ${String(cause)}`),
    };
    const rotator = new SizeRotator(
      { mode: 'rotate-size', appName: 'app', maxSize: 100, maxFiles: 5 },
      dir,
      'log',
    );
    await rotator.prepare(10, entry(), new Date(), io);
    expect(
      errors.some((e) => String(e).includes('SizeRotator') && String(e).includes('EPERM')),
    ).toBe(true);
  });
});
