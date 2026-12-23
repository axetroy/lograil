---
'lograil': patch
---

Simplify CI verification to reduce runner pressure and queue timeouts: test only on Node 20 across Ubuntu, Windows and macOS, and let `release.yml` run the verify pipeline once on pushes to `main` instead of running it twice.
