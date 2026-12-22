---
'lograil': patch
---

Optimize the logging hot path: avoid the redundant second redaction pass, intercept synchronous plugins without Promise chains, speed up bare-key secret detection and plain-JSON checks, cache formatted output across transports, and reuse frozen ContextStore snapshots. Adds an optional `Transport.needsFormatted` flag for structured sinks that ignore the formatted string.
