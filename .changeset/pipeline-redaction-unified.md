---
'lograil': patch
---

Unify the redaction walkers in `createRedactProcessor` into a single `redactValue` traversal driven by one `shouldRedact` predicate, so bare keys and dotted/wildcard path specs share the same engine; add a fast-path detector (`containsRedactable`) that short-circuits without allocation when nothing matches. Replace the `Pipeline.version` processor-list counter with a terminal processor registered via `setFinalProcessor`, which runs last in `Pipeline.process`; the Logger now registers its final redaction pass via `setFinalProcessor`, drops the `pipelineVersionAtInit` bookkeeping, and re-runs redaction only when plugins registered entry interceptors.
