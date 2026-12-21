# Review swarm: fallback, outage handling and prompt-size guardrail

## Fallback policy

Respect the [model restrictions](model-selection.md) for every attempt. A
`family:` request keeps its named family. A single assembled review and a
two-phase review do not substitute another reviewer. Record a failed or
unavailable request explicitly. For a recoverable failure, retry the same model
only within the assigned budget. Never retry an adverse verdict as an outage.

For direct panel routes only, the caller may explicitly authorize substitution.

- `--fallback-mode off` (default)
- `--fallback-mode ask` (exit code `4`, asks for rerun decision)
- `--fallback-mode auto` (tries `--fallback-order`, default `codex,claude`)
- `--fallback-target-backends a,b` — **required whenever fallback is enabled**.
  There is no default target list: enabling `ask`/`auto` without naming targets
  is an input error, so a substitute reviewer can never be swapped in for a
  backend you did not explicitly nominate.

Supply `--fallback-order` with only permitted destinations. An unavailable family
or host guard match in an automatic route causes a preflight error. Verify the
executed model, actual prompt bytes, tool access and independence again after
any authorized substitution. One seat contributes at most one final report.

## Backend outage handling (retry + availability report)

Backend infrastructure failures are classified and handled distinctly from
review content, so a degraded run is legible as "backend down" rather than
mistaken for reviewer disagreement:

- Check each seat's `failure_class`. Infrastructure failures include timeouts,
  crashes and empty output. A malformed criteria block is a content failure.
  Configuration failures include output collisions and observed exposure to
  host memory. A change to the original output or its runtime evidence is an
  integrity failure. Output collisions and changed outputs stop fallback for
  that seat and yield no verdict. Preserve the record and investigate before a fresh run.
  A successful seat carries `null`.
- `--retry-empty-output N` (default `0` — disabled, so existing callers of the
  launcher keep their behavior. `review_one.py` passes `1` except for the notebook
  roles, which use `0`). An agent whose runner exited 0 but wrote an empty output file
  is re-run at the orchestrator level up to N times — before fallback is
  considered and before the agent is recorded as `empty_output`. Retried agents
  record `empty_output_retries` in `meta.json`. In two-phase mode a phase-1
  empty output (`phase1_empty_output`) is classified infrastructure but is NOT
  auto-retried by this flag, and `--two-phase` rejects fallback — recover it
  with a manual same-model rerun (see the two-phase section).
- Empty-output retries and outer fallback stop when the seat's attempt cap or deadline is exhausted. A denied empty-output retry preserves the original failure and records the limit under `retry_denied`. Other denied launches record `attempt_budget_exhausted` or `deadline_exhausted`.
- `response_token_limit` records an unfinished response in the `capacity` class. Resolve it through the recorded same-session continuation, a model with sufficient per-response capacity, or a scoped decomposition. Later claims can still use the same backend. If the OpenCode runner's deadline or total call cap stops a continuation, the launcher records `hard_budget_exhausted` or `attempt_budget_exhausted`, respectively.
- `meta.json` always includes `unavailable_backends`: the requested model specs
  whose runs ALL failed at the infrastructure level this invocation (a
  fallback-recovered run counts by its original failure). Read entries there as
  backend outages; never fold them into a review verdict.

## Prompt-size guardrail (optional)

- `--max-prompt-bytes N` or `--max-prompt-chars N`
- `--max-prompt-overflow fail|truncate`

When enabled, guardrails apply to global inputs and backend override inputs.
A seat that receives a truncated input can supply diagnostics only. The launcher records
`input_truncated` per seat using its actual post-fallback inputs. A complete backend
override keeps its own eligibility when an unused default input was truncated.
