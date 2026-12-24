---
'lograil': patch
---

Unify transport circuit breakers, error reporting, and peer-receiver registries into shared infrastructure. Let the core write queue serialize OS-native and cluster IPC writes so bursts cannot fork unbounded child processes, bound IPC ack maps and clean up ack timers, cap OTLP POST batches at `batchSize`, align `OtlpTransport.onError` with the `Transport` contract, and route Electron IPC resolution through the single `electron-binding` entry point.
