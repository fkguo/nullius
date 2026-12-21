Command, script and asset paths in this reference are relative to the `review-swarm` skill directory. Markdown links are relative to this reference. Cross-section names follow the routes in [SKILL.md](../SKILL.md).

## Quick start (reviewer selection and family evidence)

Check [model selection](model-selection.md) and [host-aware execution](execution-and-identity.md).
Set `REVIEW_MODELS` to a comma-separated list of permitted `family:<name>` selectors from the
active roster, sufficient for the required quorum. Use a fresh directory for every review.
Reserve unused output names, including any backend overrides, phase outputs and
capture paths. A single assembled review cannot redirect the generated output.
A command-line model selection replaces the configured model selection.
A prompt limit in either unit replaces the configured limit. Specify one
unit per invocation. Empty selectors, duplicate configuration keys and
empty review inputs stop dispatch.
Each reported backend session may belong to only one seat across phases and retries.
An unobserved session supplies no evidence of separation. A modified report,
runtime observation or captured original invalidates its seat before aggregation.
The packet must supply the evidence or authorized access needed to assess the actual source.
`--review-target` binds bytes for freshness without adding material to any prompt.

```bash
python3 scripts/bin/run_multi_task.py \
  --out-dir /path/to/review \
  --system /path/to/reviewer_system.md \
  --prompt /path/to/packet.md \
  --review-target /path/to/artifact \
  --models "${REVIEW_MODELS:?}" \
  --check-review-contract --check-convergence
```

Choose the intended reviewer models explicitly. Verify actual identity and input/method independence
before crediting the review; there is no automatic family rotation to rely on.

## Observe long verification calls

Before dispatch, define the exact acceptance conditions or tolerance justified by the
intended use, exclusions, expected duration, observation interval, retry and resource
limits. Stop once those conditions are met. For a recomputation of comparable scope, start with
at least the main execution's elapsed time. Allow extra time for a slower
model, full source reading, and the required output. Use the same seat across
observation intervals. The launcher defaults to `--timeout-secs 0`. Supply a
positive hard limit when required by the operator or the task's resource budget.

Check the host's running state and the launcher's `trace.jsonl`. For Claude,
`--claude-live-capture` exposes stream progress and `--expected-secs` sets a soft
observation threshold. For a backend that only writes at completion, an unchanged
output file alone leaves progress unknown. Continue observing a healthy running
seat until completion, a confirmed failure, an explicit stop, or a binding limit.
Keep partial output for diagnosis and use the terminal receipt for acceptance.

**Per-response token limits.** An OpenCode seat allows up to two same-session
continuations after an observed `reason: "length"`. These share the seat's
deadline and stay within one launcher invocation. The runner publishes the
complete final response and preserves earlier material and continuation inputs
as diagnostics. A response still truncated after the allowed continuations
reports `response_token_limit`. A deadline or total call cap that prevents
continuation has a separate [budget failure](fallback-and-outages.md).
Use a model with a confirmed larger response budget, or split a complex task
into independently checkable parts with their own full premises and receipts.
Reassemble and check the result on the original domain. A resumed seat counts
once for independence. The absence of an observed length signal leaves the
cause of an incomplete result unknown.

## Convergence check

`--check-convergence` records the following fields under `meta.json` → `convergence`.

| Field | Interpretation |
| --- | --- |
| `panel_complete` | At least two requested seats and a distinct eligible report for every seat. One unavailable or excluded seat makes the requested panel incomplete even if the family count is sufficient. |
| `quorum_satisfied` | Completed eligible family count meets the configured minimum. |
| `review_consensus` | `approved`, `rejected`, `disagreement` or `incomplete` from explicit checked verdicts. A unanimous rejection has `verdict_agreement: true` and `converged: false`. |
| `converged` | Complete panel, family quorum and unanimous READY or PASS. This describes reviewer approval on the bound inputs only. |
| `similarity`, `lexical_threshold_met` | Diagnostic Jaccard overlap and comparison with `--convergence-threshold`. Neither changes approval or justifies another call. |
| `scientific_acceptance` | Always `not_assessed`. Verify claims, coverage, method and input independence separately. |

Exit zero records successful delivery, including negative verdicts. Check the current
[freshness report](gate-loop-and-freshness.md) and whether it covers the actual target.

Apply the [gate-loop discipline](gate-loop-and-freshness.md) to the actual evidence, blockers
and dispositions. Unknown identities, unchecked contracts and unavailable roster entries
cannot supply quorum. See also [incomplete reviews](delivery-and-runtime-evidence.md).
