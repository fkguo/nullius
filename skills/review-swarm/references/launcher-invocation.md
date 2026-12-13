Command, script and asset paths in this reference are relative to the `review-swarm` skill directory. Markdown links are relative to this reference. Cross-section names follow the routes in [SKILL.md](../SKILL.md).

## Quick start (reviewer selection and family evidence)

Select the intended models explicitly and map their exact model identifiers in an agents file when
family attribution is required. Same-family native reviews stay separate unless deliberately executed
as CLI seats for aggregation (see [Host-aware execution](execution-and-identity.md)). Wired routes are `claude/...`,
`codex/...`, `gemini/...`, `kimi/...`, and any OpenCode `provider/model`. The examples below suggest
routes from each host; the route labels alone do not prove the executed families:

- From a **Claude** host → `codex/...`, `gemini/...`, `zhipuai-coding-plan/glm-5.2` (not `claude/...`).
- From a **Codex** host → `claude/...`, `gemini/...`, `zhipuai-coding-plan/glm-5.2` (not `codex/...`).
- From an **OpenCode/GLM** host → `claude/...`, `codex/...`, `gemini/...` (not the OpenCode lane).

Example, driven from a Claude host (three non-Claude reviewers):

```bash
python3 scripts/bin/run_multi_task.py \
  --out-dir /tmp/cross_family_review \
  --system /path/to/reviewer_system.md \
  --prompt /path/to/packet.md \
  --models codex/default,gemini/default,zhipuai-coding-plan/glm-5.2 \
  --agents-file /path/to/agents.json \
  --check-review-contract
```

Choose the intended reviewer models explicitly. Verify actual identity and input/method independence
before crediting the review; there is no automatic family rotation to rely on.

## Observe long verification calls

For an independent derivation or recomputation of comparable scope, start with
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
as diagnostics. An exhausted continuation path reports `response_token_limit`.
Use a model with a confirmed larger response budget, or split a complex task
into independently checkable parts with their own full premises and receipts.
Reassemble and check the result on the original domain. A resumed seat counts
once for independence. The absence of an observed length signal leaves the
cause of an incomplete result unknown.

## Convergence check

```bash
python3 scripts/bin/run_multi_task.py \
  --out-dir /tmp/multi_review \
  --system /path/to/system.md \
  --prompt /path/to/task.md \
  --models codex/default,gemini/default,zhipuai-coding-plan/glm-5.2 \
  --check-convergence \
  --check-review-contract \
  --agents-file /path/to/agents.json \
  --convergence-threshold 0.8
```

`--check-convergence` reports lexical similarity (Jaccard) for eligible, completed reviews.
The `converged` flag needs at least two such reviews, the declared family quorum
(`quorum_satisfied`), agreement on their explicit verdicts (`verdict_agreement`) and the
configured similarity threshold. Opposing verdicts remain visible even when the reports use
nearly identical wording. Two negative reviews may agree. The score cannot decide acceptance
or justify rerunning a reviewer solely for a different choice of words.

Apply the [gate-loop discipline](gate-loop-and-freshness.md) to the actual evidence, blockers
and dispositions. Unknown identities, unchecked contracts and unavailable roster entries
cannot supply quorum. See also [incomplete reviews](delivery-and-runtime-evidence.md).
