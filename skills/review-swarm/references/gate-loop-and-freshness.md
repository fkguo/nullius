Command, script and asset paths in this reference are relative to the `review-swarm` skill directory. Markdown links are relative to this reference. Cross-section names follow the routes in [SKILL.md](../SKILL.md).

### Use an approved acceptance baseline

Before a formal acceptance review, get the governing criteria, assertions, tolerances,
exclusions, reference data and checking code from a project-approved revision or
record outside the candidate's control. Bind the exact versions used, including any
decision-critical checker dependencies, by revision or content hash separately from
the candidate's snapshot. Freshness establishes which inputs the review used.
The approved source establishes which rules may decide acceptance.

When a candidate changes an applicable rule as well as the artifact it judges, assess
the artifact under the approved rule and assess the proposed rule change on its own
evidence. If the approved check cannot evaluate a new behavior, record it as unavailable
until the project approves criteria for that behavior independently of the candidate's
result. For a first acceptance review, use criteria established by the project before
the candidate result is inspected.

### Re-review after every fix (gate-loop discipline)

Convergence is a property of the **reviewers' agreement on the current artifact**, never a
self-pronouncement after applying a fix. The gate loop is review → fix → **re-run the independent
reviewers on the fixed artifact** → repeat, and it converges only when the reviewers themselves return
clean. Re-review after **every** correction round, including ones that look trivial or single-line: a fix
can introduce a **new** defect — a corrected transcription line that silently drops a magnitude factor, or
a refactor that re-breaks an invariant — that exists only after the fix and is caught only by the next
independent round. Skipping the confirmation round because the change "obviously" closed the finding is the
failure mode this rule exists to stop. The leader integrates and decides, but does **not** declare
convergence in place of the reviewers.

**"Clean" is defined by severity, and the loop has a stop condition.** Reviewers grade every finding
on a shared three-level scale:

- **BLOCKING** — changes a result, claim, or contract; violates input identity, target-value
  isolation, or origin traceability; turns a silent failure into an apparent success; or is a
  resolved difference beyond the declared [reference-reproduction tolerance](result-and-artifact-roles.md).
  BLOCKING findings must be fixed and re-reviewed.
- **HIGH** — a correctness risk inside the declared scope that does not change current results
  (e.g. a declared failure mode with no regression test). Fix before the artifact's acceptance
  point; a batch of HIGH fixes takes one confirmation round together, and does not restart the
  full independent panel unless production logic changed.
- **LOW** — hardening beyond the declared scope, mutation-style test strengthening, style. Never
  blocks by itself; each LOW finding gets an explicit disposition (fix now / attach to a named
  acceptance point / discard with a stated reason) — dispositioned, not silently dropped.

Convergence = zero BLOCKING findings on the current artifact, every HIGH fixed or scheduled at its
named acceptance point, and every LOW dispositioned. When another workflow's severity scheme also
applies to the same artifact (e.g. a member-cycle blocking/non-blocking grading), the stricter
classification governs: an in-scope correctness risk that is HIGH here never demotes to a
deferrable non-blocking finding there — it blocks the artifact's acceptance point either way. A round that produces only LOW findings is a
converging round, not grounds for another full cycle. Once an artifact has passed a full review pair,
later findings re-open it only if they meet the BLOCKING bar — "keep reviewing until no reviewer can
imagine a stronger test" is an unbounded loop, not a standard. A later non-BLOCKING finding still
receives the standard disposition (fix now / attach to a named acceptance point / discard with a
stated reason): not re-opening the artifact is not discarding the finding.

The loop is also **bounded**: cap review rounds per artifact (default 5, counting every round that
reviewed a candidate of this artifact). Hitting the cap is not a license for one more round — it
forces the narrowing rule: narrow the artifact's scope, reduce the claim's strength, or take the
blocking question to the project owner. The mandatory confirmation round after an applied fix batch
is unaffected — the cap bounds how many candidate revisions the loop may consume, not whether a
revision gets its confirmation. Batch fixes: one confirmation round
covers the whole accumulated fix batch, scoped to the exact delta by default (see [packet composition](review-one-flags.md)). Run the [shared checker](delivery-and-runtime-evidence.md) on
the original delivery. Use equivalent presentation variants it recognizes directly. When
a required part is missing or a verdict conflicts with the findings, inspect the original
and seek a targeted clarification within budget. Preserve the unresolved evidence and
withhold credit until the reviewer resolves the discrepancy. The leader cannot supply
a verdict by transcription.

The verdict is scoped to the exact hashes in `inputs/review_input_manifest.json`.
Use a fresh output directory. The panel launcher binds each seat's effective system
and user prompts, including backend overrides, and the scope packet when present.
It adds generated two-phase inputs and any fallback prompts before their own calls.
The single-seat entry preserves its assembled source and diff manifest.
Both entries check inputs before dispatch and again before granting any completed credit.

For a panel, repeat `--review-target FILE` for every artifact or source file whose
freshness matters. The flag tracks bytes only. It neither sends those files to the
reviewer nor establishes that the packet covers them. Check the packet against those
sources and independently establish what the reviewer read. Without a declared target,
`target_status: UNTRACKED` limits `FRESH` to the recorded inputs. Undeclared files,
browsing history and the rest of the workspace remain outside that statement.

Before counting an older run toward a later convergence or closeout, rerun the
freshness check:

```bash
python3 <nullius-root>/skills/review-swarm/scripts/bin/verify_review_freshness.py \
  --review-dir /path/to/review-out
```

Require `status: FRESH`. A target, source, correction record, context, system prompt,
packet, or diff mismatch is `STALE`, even if the edit is one character and the prior
model output says READY. Re-review the full current artifact or the complete exact delta
from the reviewed hash. Running the checker once does not authorize later edits; any
post-check mutation invalidates the acceptance state.

The standalone checker returns `0` for `FRESH`, `3` for `STALE`, and `2` for an invalid
or unreadable manifest. Both launchers return `86` when the preflight freshness check
prevents dispatch or when all seats delivered and the final check reports `STALE`
or `UNVERIFIABLE`. Delivery errors retain their own failure codes.
Read `meta.json` → `review_input_freshness` alongside the verdicts. Stale or unverifiable
panels retain historical reports and receive zero comparison, quorum or convergence credit.

The manifest is a trusted launch record, not a cryptographic signature over itself.
This gate catches accidental or uncoordinated post-review drift. If deliberate co-editing
of both an input and its manifest is in scope, commit the review directory or persist the
reported manifest SHA-256 in an external closeout record before accepting the verdict.

### Replay historical cases when changing review rules

When introducing or materially changing a review rule, replay known defects and comparable
cases independently judged acceptable. Reconstruct the material available at the original
review, withhold the expected findings and later fixes from the reviewer, and retain the
answer key for scoring. Credit a finding only when it identifies the actual failure mode.
Record missed defects and false alarms separately, and distinguish unavailable runs from
both. Keep a fixed evaluation set separate from the cases used to tune the rule.

For a recurring miss, record the affected behavior that triggers the check, the check to
run, and the case that motivates it in the project. Inspect the relevant sources and
affected callers when a diff triggers the check. A proposed engineering gate can first
report which cases it would block so the project can assess false alarms and run cost.
Observe-mode evidence evaluates the proposed rule. Formal acceptance still requires
every applicable approved check.
