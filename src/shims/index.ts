/**
 * Node.js API shims — the single entry point for all Node built-in module
 * access in lograil. Every consumer imports from this module instead of
 * `node:*` directly, so browser builds can swap the whole file at once
 * via the `browser` field in `package.json`.
 *
 * If you need a new Node API, add the re-export here **and** the matching
 * stub in `index.browser.ts`. ESLint will flag any direct `node:*` import
 * outside this file.
 */

// --- os ---
export { tmpdir } from 'node:os';

// --- path ---
export { basename, dirname, join } from 'node:path';

// --- fs/promises ---
export { mkdir, open, rename, rm, stat, readdir } from 'node:fs/promises';

// --- cluster ---
import cluster from 'node:cluster';
export function isClusterWorker(): boolean {
  return cluster.isWorker === true;
}

// --- worker_threads ---
import { parentPort } from 'node:worker_threads';
export function getWorkerParentPort(): {
  postMessage(message: unknown, transfer?: unknown[]): void;
  on?(event: string, handler: (value: unknown) => void): unknown;
  off?(event: string, handler: (value: unknown) => void): unknown;
} | null {
  if (parentPort) return parentPort;
  const globalPort =
    typeof globalThis !== 'undefined'
      ? (
          globalThis as {
            parentPort?: { postMessage?: (message: unknown, transfer?: unknown[]) => void };
          }
        ).parentPort
      : undefined;
  return typeof globalPort?.postMessage === 'function'
    ? (globalPort as {
        postMessage(message: unknown, transfer?: unknown[]): void;
        on?(event: string, handler: (value: unknown) => void): unknown;
        off?(event: string, handler: (value: unknown) => void): unknown;
      })
    : null;
}

export function isNodeWorkerThread(): boolean {
  if (typeof parentPort?.postMessage === 'function') return true;
  const globalPort =
    typeof globalThis !== 'undefined'
      ? (globalThis as { parentPort?: { postMessage?: unknown } }).parentPort
      : undefined;
  return typeof globalPort?.postMessage === 'function';
}

// --- dgram ---
import dgram from 'node:dgram';
export function sendUdpDatagram(
  host: string,
  port: number,
  payload: string,
  callback: (err: Error | null) => void,
): void {
  const socket = dgram.createSocket('udp4');
  socket.once('error', (err) => {
    socket.close();
    callback(err);
  });
  socket.send(payload, port, host, (err) => {
    socket.close();
    callback(err);
  });
}

// --- child_process (for OS-native transports) ---
export { spawn, execFile } from 'node:child_process';

// --- os platform (for OS-native transports' availability detection) ---
export function osPlatform(): string {
  return process.platform;
}
