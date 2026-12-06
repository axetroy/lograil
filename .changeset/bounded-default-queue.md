---
"lograil": patch
---

Bound the default logger transport queue at 10,000 entries so direct singleton usage cannot accumulate an unbounded in-memory backlog. Set `maxQueueDepth: 0` explicitly to opt out.
