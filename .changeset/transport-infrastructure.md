---
'lograil': patch
---

Unify transport circuit breakers, error reporting, and peer-receiver registries into shared infrastructure. Let the core write queue serialize OS-native and cluster IPC writes so bursts cannot fork unbounded child processes, bound IPC ack maps and clean up ack timers, cap OTLP POST batches at `batchSize`, align `OtlpTransport.onError` with the `Transport` contract, and route Electron IPC through the single `electron-binding` entry point.

Additional fixes in this release:

- `FileTransport`: use the captured `RAW_CONSOLE_ERROR` instead of live `console.error` so `redirectConsole()` cannot cause infinite recursion on disk errors; attribute `_lastWrittenEntry` at task start so failures are reported against the correct entry; harden `closeHandle`/`close` lifecycle (null handle before await, report close errors, always reset rotator + closed flag); report unexpected rename errors in `SizeRotator` instead of swallowing them.
- `file-rotator`: fix `trimBucketSeq` to compare `.{seq}.` numerically (was deleting the active file when seq ≥ 10 due to lexicographic sort); protect the active custom-named file in `trimRing`; unify `trimRing`/`trimTimeRing`/`trimBucketSeq` into a shared `deleteExcess` primitive; report unexpected rename errors via `onError`.
- `async-context`: share the `EMPTY_RECORD` sentinel across both implementations so the no-ambient-context fast path allocates nothing per log call.
- `formatter`: don't track empty objects in `safeStringify`'s WeakSet tracker so the shared `EMPTY_RECORD` sentinel (used for both `context` and `metadata`) isn't flagged as `[Circular]`.
- `package.json`: drop dead `dist/*/runtime/process.js` browser mappings.
- `tsconfig.cjs.json`: extend `tsconfig.esm.json` with declarations disabled, removing 112 redundant `.d.ts` files (~484 KB) from `dist/cjs`.
