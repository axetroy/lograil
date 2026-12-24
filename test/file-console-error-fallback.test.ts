import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LogEntry } from '../src/types.js';

// Hoisted: mock the shim so `open` rejects, forcing a write error on first
// write. With no onError hook, FileTransport falls back to console.error.
vi.mock('../src/shims/index.js', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    open: vi.fn().mockRejectedValue(new Error('ENOSPC: no space left on device')),
  };
});

import { FileTransport } from '../src/transport/file.js';

function entry(message: string): LogEntry {
  return {
    level: 30,
    levelName: 'info',
    message,
    args: [],
    timestamp: Date.now(),
    time: new Date().toISOString(),
    scope: undefined,
    pid: 1,
    context: {},
    metadata: {},
  };
}

describe('FileTransport - console.error fallback', () => {
  it('uses the captured raw console.error so redirectConsole cannot cause recursion', async () => {
    const captured = vi.fn();
    const replaced = vi.fn();
    vi.stubGlobal('console', { ...console, error: captured });
    // RAW_CONSOLE_ERROR is captured when core/raw-console.js loads; reset the
    // module registry so the freshly imported FileTransport shares this capture.
    vi.resetModules();
    const { FileTransport } = await import('../src/transport/file.js');
    console.error = replaced;
    const dir = mkdtempSync(join(tmpdir(), 'lograil-consolerr-'));
    try {
      const t = new FileTransport({ mode: 'single', appName: 'app', dir, ext: 'log' });
      t.write(entry('boom'), 'boom');
      await t.flush().catch(() => {});
      expect(captured).toHaveBeenCalled();
      expect(String(captured.mock.calls[0][0])).toContain('[lograil] FileTransport write error:');
      expect(replaced).not.toHaveBeenCalled();
      await t.close().catch(() => {});
    } finally {
      vi.unstubAllGlobals();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flush() rejects when a write fails, so callers know the log was not persisted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lograil-flushreject-'));
    try {
      const t = new FileTransport({ mode: 'single', appName: 'app', dir, ext: 'log' });
      // No onError — the diagnostic goes to the captured raw console.error and
      // the promise rejects, so flush() must surface the failure.
      t.write(entry('boom'), 'boom');
      let flushed = false;
      let rejected: unknown;
      await t.flush().then(
        () => {
          flushed = true;
        },
        (err) => {
          rejected = err;
        },
      );
      expect(flushed).toBe(false);
      expect(rejected).toBeInstanceOf(Error);
      expect(String(rejected)).toContain('ENOSPC');
      await t.close().catch(() => {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
