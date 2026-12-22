---
'lograil': patch
---

Optimize the logging hot path:

- Skip the redundant second redaction pass when no plugin interceptor is registered and no processor was added after construction (`Pipeline.version` guard).
- Add `PluginManager.interceptSync()` to run synchronous `onEntry` hooks without creating per-entry Promise chains; asynchronous hooks fall back to the existing Promise path.
- Speed up bare-key secret detection (`containsBareSecret`) with key length/first-character prefiltering, an ancestor stack instead of a `WeakSet` per entry, and `for…in` instead of `Object.keys()`.
- Speed up `isPlainJsonable` with a single `Object.getPrototypeOf` check instead of an `instanceof`/`constructor.name` chain.
- Cache formatted output by formatter identity across transports sharing the same formatter; add `Transport.needsFormatted = false` for structured sinks (IPC/OTLP/Live/Broadcast) that ignore the formatted string.
- Freeze merged context inline in `buildEntry` so `freezeEntry` skips re-cloning; reuse a shared frozen `EMPTY_ARGS` for empty argument arrays; replace `rest.find()` with a `for` loop.
- Fix `redactBareNode`/`redactNode` to return the original `Error` when no fields change, so `entry.error` is no longer unnecessarily replaced.

Also fixes CI: declare `esbuild` as a direct devDependency for the bundler-browser integration test.
