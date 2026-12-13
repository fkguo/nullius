# @nullius/rep-sdk

Agent-native core SDK for the Research Evolution Protocol (REP). Library-only; modular sub-exports for client, server, transport, validation, discovery, and signals.

## Layer

Independent protocol substrate. Sits alongside the shared contracts layer rather than under the control plane — REP is a separate protocol concern and does not flow through `@nullius/orchestrator` state. See root [AGENTS.md](../../AGENTS.md) §Key Checked-in Authority.

## Subpath exports

| Entry | Use for |
| --- | --- |
| `@nullius/rep-sdk` | Top-level barrel |
| `@nullius/rep-sdk/client` | REP client primitives |
| `@nullius/rep-sdk/server` | REP server primitives |
| `@nullius/rep-sdk/transport` | Transport adapters |
| `@nullius/rep-sdk/validation` | Envelope and asset validation, verification projections and outcome scoring |
| `@nullius/rep-sdk/discovery` | Discovery contracts |
| `@nullius/rep-sdk/signals` | Signal types and helpers |

## Scoring an outcome

`validateAsset('outcome', value)` checks the stored asset and its content address. Historical assets may lack a run identifier. Any stored Research Desirability Index (RDI) score records the earlier decision.

For a fresh score, pass `evaluateRdiGate` the outcome, `scores`, a projection from `deriveReproducibilityProjection`, and `currentEligibility`. The host supplies the current validity and reuse decision for the exact run, outcome ID and subject verdict reference. Use `null` when this observation is unavailable. Only `validity: 'active'` and `decision: 'allow'` permit reuse. The host must resolve and authenticate the underlying records, including any revocations or replacements. The SDK checks the supplied records locally.

Current scoring requires a decisive verified result for the same nonblank run ID. The outcome must satisfy `CurrentRdiCandidate` in the outcome schema, and its artifacts must match the complete verification subject source set. Both sides hash the canonical JSON array of `[uri, sha256]` pairs sorted by URI in UTF-16 code unit order. An empty set, duplicate URI or different digest prevents scoring. If the subject explicitly links an `outcome_id`, it must also match. The SDK returns each check and leaves the original outcome unchanged.

Coverage must account for each distinct subject and verdict once. A missing decisive check must identify its subject consistently by ID and artifact reference. Several checks may be missing for one subject. Across the entire table each subject ID must identify one reference and each reference must identify one subject ID. Conflicts prevent projection. A failed verdict for a different subject can coexist with a verified result.

Each score and weight must be finite and between 0 and 1. Defaults are 0.4 for novelty and 0.2 each for generality, significance and citation impact. Partial overrides retain unspecified defaults. The resulting weights must sum to 1 within floating-point roundoff. Invalid numerical input raises a range error before a ranking can be emitted.

## Run-scoped signals

Pass one run in event order to `extractSignals`. Group by `run_id` before calling it on a combined log, then call `selectStrategy` separately for each run. Both functions reject malformed records, duplicate identifiers and mixed or missing run IDs. Supplied sequence numbers must increase. Each signal lists distinct contributing event IDs in `source_event_ids`. Only signals already detected, unexpired, unsuppressed and carrying positive confidence contribute to the selection and its explanation. The selector uses the current system time.

A `method_plateau` alert requires at least three consecutive selection cycles ending at the current cycle with failures of the same recorded method under the same strategy. Each failure must match a computation start. Multiple retries count once per cycle. A completed or still running job for that method prevents counting the cycle as failed. Overlapping starts for one job ID leave the attempts ambiguous. Every involved method is excluded from the failure count for that cycle. A strategy rejection alone provides no evidence that a method ran. This alert describes execution failures. It cannot determine whether the research direction is promising.

A strategy selection starts a cycle. The `stagnation` advisory counts consecutive recorded cycles without a medium or higher alert or a first publication alongside a passed computation check for that strategy. The count resets at each cycle where the recorded failures reach the method alert threshold. A later change of method removes the earlier alert from current recommendations while preserving that reset. A matched check links computation start and completion to verification start and pass by their identifiers. Publication and check records in one cycle cannot prove that a specific outcome was verified. Revoked and superseded publications do not trigger a cross-check or reset this count. `publication_count` includes repeats, and `repeat_publication_count` counts publications whose outcome ID appeared earlier in the supplied run. A low-priority `request_guidance` asks the reader to review those records. Missing records alone cannot establish a lack of scientific progress. The selector only recommends a preset and never stops a run.

## Build & test

```bash
pnpm -C packages/rep-sdk build    # tsc + smoke-exports.mjs
pnpm -C packages/rep-sdk test
```

`scripts/smoke-exports.mjs` runs as part of `build` to catch broken sub-exports early.

## See also

- Root [AGENTS.md](../../AGENTS.md) §Key Checked-in Authority
- [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md) — layer model context
