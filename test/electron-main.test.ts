import { describe, it, expect, vi, beforeEach } from 'vitest';

const getName = vi.fn(() => 'MyApp');
const getPath = vi.fn((p: string) => (p === 'appData' ? '/fake/appdata' : '/fake'));
const ipcOn = vi.fn();
const ipcRemove = vi.fn();
const appOn = vi.fn();
const appRemove = vi.fn();

vi.mock('../src/runtime/electron-binding.js', () => ({
  isElectronProcess: () => true,
  getElectron: () => ({
    app: { getName, getPath, on: appOn, removeListener: appRemove },
    ipcMain: { on: ipcOn, removeListener: ipcRemove },
  }),
  getElectronApp: () => ({ getName, getPath, on: appOn, removeListener: appRemove }),
}));

import { createElectronMainRuntime } from '../src/runtime/electron-main.js';
import { ConsoleTransport } from '../src/transport/console.js';
import { FileTransport } from '../src/transport/file.js';
import { RENDERER_PROCESS_MARKER, RENDERER_PROCESS_SYMBOL } from '../src/transport/electron-ipc.js';
import type { LogEntry } from '../src/types.js';

describe('createElectronMainRuntime', () => {
  beforeEach(() => {
    getName.mockClear();
    getPath.mockClear();
    ipcOn.mockClear();
    ipcRemove.mockClear();
  });

  it('reports electron/main metadata', () => {
    const rt = createElectronMainRuntime();
    expect(rt.name).toBe('electron');
    expect(rt.processType).toBe('main');
    expect(rt.hasFileSystem()).toBe(true);
  });

  it('defaults to console + rotating file transports', () => {
    const rt = createElectronMainRuntime();
    const ts = rt.defaultTransports();
    expect(ts.some((t) => t instanceof ConsoleTransport)).toBe(true);
    expect(ts.some((t) => t instanceof FileTransport)).toBe(true);
  });

  it('applies disk-safety defaults to both file transports', () => {
    const rt = createElectronMainRuntime();
    const files = rt
      .defaultTransports()
      .filter((t): t is FileTransport => t instanceof FileTransport);
    expect(files.length).toBe(2);
    for (const f of files) {
      expect(f.caps).toMatchObject({
        maxSize: 10 * 1024 * 1024,
        maxFiles: 14,
        maxTotalSize: 200 * 1024 * 1024,
        maxAge: 14 * 24 * 60 * 60 * 1000,
      });
    }
  });

  it('lets fileTransportOptions override the disk-safety defaults', () => {
    const rt = createElectronMainRuntime({
      fileTransportOptions: { maxFiles: 3, maxTotalSize: 1024, maxAge: 86_400_000 },
    });
    const files = rt
      .defaultTransports()
      .filter((t): t is FileTransport => t instanceof FileTransport);
    for (const f of files) {
      expect(f.caps).toMatchObject({
        maxFiles: 3,
        maxTotalSize: 1024,
        maxAge: 86_400_000,
      });
    }
  });

  it('derives the default log path from app.getPath("logs")', () => {
    const rt = createElectronMainRuntime();
    const ts = rt.defaultTransports();
    const file = ts.find((t) => t instanceof FileTransport) as FileTransport;
    // appName 'main' under the app's `logs` directory.
    expect(getPath).toHaveBeenCalledWith('logs');
    expect(file.name).toContain('file:main');
  });

  it('disableFile yields console only', () => {
    const rt = createElectronMainRuntime({ disableFile: true });
    const ts = rt.defaultTransports();
    expect(ts).toHaveLength(1);
    expect(ts[0]).toBeInstanceOf(ConsoleTransport);
  });

  it('receiveFromRenderer:false omits attachReceiver; default registers it', () => {
    const rtNo = createElectronMainRuntime({ receiveFromRenderer: false });
    expect(rtNo.attachReceiver).toBeUndefined();

    const rtYes = createElectronMainRuntime();
    expect(typeof rtYes.attachReceiver).toBe('function');
    const unreg = rtYes.attachReceiver!(() => {});
    expect(typeof unreg).toBe('function');
    expect(ipcOn).toHaveBeenCalled();
    unreg();
    expect(ipcRemove).toHaveBeenCalled();
  });

  it('uses fixed main / renderer base names under the app logs directory', () => {
    const rt = createElectronMainRuntime();
    const ts = rt.defaultTransports();
    const files = ts.filter((t): t is FileTransport => t instanceof FileTransport);
    expect(files[0].name).toContain('file:main');
    expect(files[1].name).toContain('file:renderer');
  });

  it('emits separate main + renderer log files when receiving from renderer', () => {
    const rt = createElectronMainRuntime();
    const ts = rt.defaultTransports();
    const files = ts.filter((t): t is FileTransport => t instanceof FileTransport);
    // main.log + renderer.log (formatted as main.{date}.{index}.log etc.)
    expect(files).toHaveLength(2);
    expect(files[0].name).toContain('file:main');
    expect(files[1].name).toContain('file:renderer');
  });

  it('renderer entries route to the renderer file and are excluded from main', () => {
    const rt = createElectronMainRuntime();
    const ts = rt.defaultTransports();
    const files = ts.filter((t): t is FileTransport => t instanceof FileTransport);
    const [mainFile, rendererFile] = files;
    const mainEntry: LogEntry = {
      level: 30,
      levelName: 'info',
      message: 'from main',
      args: [],
      timestamp: 1,
      time: '',
      context: {},
      metadata: {},
    };
    const rendererEntry: LogEntry = {
      ...mainEntry,
      message: 'from renderer',
      metadata: { [RENDERER_PROCESS_MARKER]: 'renderer' },
    } as unknown as LogEntry & Record<symbol, unknown>;
    (rendererEntry as LogEntry & Record<symbol, unknown>)[RENDERER_PROCESS_SYMBOL] = 'renderer';

    expect(mainFile.filter?.(mainEntry)).toBe(true);
    expect(mainFile.filter?.(rendererEntry)).toBe(false);
    expect(rendererFile.filter?.(mainEntry)).toBe(false);
    expect(rendererFile.filter?.(rendererEntry)).toBe(true);
  });

  it('disableFile still omits the renderer file', () => {
    const rt = createElectronMainRuntime({ disableFile: true });
    const ts = rt.defaultTransports();
    expect(ts.some((t) => t instanceof FileTransport)).toBe(false);
  });
});

describe('createElectronRuntime (P1-6: process-type detection)', () => {
  // `createElectronRuntime` chooses between the main and renderer runtimes
  // using `process.versions.electron` / `process.type`. In the test
  // environment (plain Node, no Electron), `isMainProcess()` must return
  // false → renderer runtime. The renderer runtime is created successfully
  // even without a real Electron install because `safeRequireIpcRenderer`
  // in `electron.ts` swallows the missing-module error.
  it('selects the renderer runtime in plain Node (no process.versions.electron)', async () => {
    const { createElectronRuntime } = await import('../src/runtime/electron.js');
    const adapter = createElectronRuntime();
    expect((adapter as { processType?: string }).processType).toBe('renderer');
  });

  it('selects the main runtime when process.versions.electron is present', async () => {
    const { createElectronRuntime } = await import('../src/runtime/electron.js');
    const originalVersions = (process as unknown as Record<string, unknown>).versions;
    Object.defineProperty(process, 'versions', {
      value: { ...(originalVersions as Record<string, unknown>), electron: '28.0.0' },
      writable: true,
      configurable: true,
    });
    try {
      const adapter = createElectronRuntime();
      expect((adapter as { processType?: string }).processType).toBe('main');
      expect((adapter as { attachReceiver?: unknown }).attachReceiver).toBeTypeOf('function');
    } finally {
      Object.defineProperty(process, 'versions', {
        value: originalVersions,
        writable: true,
        configurable: true,
      });
    }
  });

  it('selects the renderer runtime when process.type is "renderer" (Electron)', async () => {
    const { createElectronRuntime } = await import('../src/runtime/electron.js');
    const originalVersions = (process as unknown as Record<string, unknown>).versions;
    const originalType = (process as unknown as Record<string, unknown>).type;
    Object.defineProperty(process, 'versions', {
      value: { ...(originalVersions as Record<string, unknown>), electron: '28.0.0' },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(process, 'type', {
      value: 'renderer',
      writable: true,
      configurable: true,
    });
    try {
      const adapter = createElectronRuntime();
      expect((adapter as { processType?: string }).processType).toBe('renderer');
    } finally {
      Object.defineProperty(process, 'versions', {
        value: originalVersions,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(process, 'type', {
        value: originalType,
        writable: true,
        configurable: true,
      });
    }
  });
});
