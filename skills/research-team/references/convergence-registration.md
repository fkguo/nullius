Command, script and asset paths in this reference are relative to the `research-team` skill directory. Markdown links are relative to this reference. Cross-section names follow the routes in [SKILL.md](../SKILL.md).

## Non-negotiable contracts (fail-fast)

- Keep the original report. Accept equivalent Markdown layouts, including numbered headings and wrapped findings. If the evidence, a decision or its scope remains ambiguous, compare the passage with its source and ask for clarification of that point. Do not grant approval on the strength of formatting, length or a paraphrase alone.
- **Report consistency.** Give one verdict and one status per replication row. In a numbered step, place its single step verdict on a separate line. Subheadings inside the step do not start a new step. Each `Comparison` must agree with the corresponding Reproduction Summary row. Duplicate verdicts or summary rows cannot converge. When the template repeats the sweep section, the consistency verdicts must agree. An explicit failure blocks even when the cycle permits omitting the sweep.
- **Configuration.** Direct checks follow the cycle's configuration lookup. An explicit `RESEARCH_TEAM_CONFIG` takes precedence. Otherwise the checks start at `--notes` and use the project root as a fallback. Passing `--project-root` for artifact storage does not override a configuration next to the notes.
- **Strict convergence, severity-graded**: if either member reports mismatch/fail/needs revision, you must fix and rerun until converged (or explicitly narrow/kill as `SCOPE`/`MATCHING`). Review findings carry a severity grade, and only the top grade blocks by itself:
  - **Blocking**: the finding changes a recorded result, invalidates a verification claim, breaks input identity / target-value isolation / origin traceability, is a mismatch/fail inside the declared reproduction scope, or is a Major Gap inside the declared scope (a load-bearing item that cannot be verified from the packet, or required evidence that is missing). Convergence requires every blocking finding fixed and re-reviewed. An unresolved analytic discrepancy on the common domain blocks the claim of reproducing the printed expression. If independent derivations support a different expression, the adjudication may accept that local result on its own evidence and must retain the discrepancy with the cited version.
  - **Non-blocking** (hardening beyond the declared scope, mutation-style test-strengthening ideas, style): reported under Minor Issues, never flipping the verdict by itself. Each non-blocking finding gets an explicit disposition in the adjudication — fix now, attach to a named later acceptance point, or discard with a stated reason — never a silent drop and never an undated "later". This is machine-enforced at the fold boundary: the convergence result carries per-member `minor_issues_count` and the SHA-256 of the report bytes, and `scripts/gates/check_adjudication_completeness.py` fails closed when a converged cycle's recorded minor issues lack completed disposition rows in the adjudication. Submit the original reports with `--member-report` for source binding before folding a converged cycle's results into the durable record.
  - A reviewer whose only findings are non-blocking reports `ready` with the findings listed for disposition; reporting `needs revision` on non-blocking findings alone is a grading error, not extra rigor.
- **Symbolic claims.** Follow [derivation-verify](../../derivation-verify/SKILL.md). For a reproduction, cite the published expression and the independently derived equivalent form, with their common domain. For a new result or unresolved discrepancy, require at least two independent blind re-derivations. Computed numbers route through [numerical-reliability-gate](../../numerical-reliability-gate/SKILL.md).
- **Formal `full_access` convergence.** Run the existing machine gate and provide two current, assessed member executions with confirmation references. Apply this cycle requirement even when the scientific evidence already establishes equivalence to a published expression.
- **Result registration at convergence**: milestone convergence is when "which result is
  current" changes, so the convergence deliverable includes updating the
  project's traceability record, not only producing the new numbers:
  - a converged headline result gets a row in the results registry
    (`nullius result set-current <result_id> --run <run_id> ...` in
    `project_index.md`) — selection is the research judgment just made at
    adjudication, so record it while it is being made;
  - every run the new result replaces is superseded on the validity ledger
    with the reason (`nullius trace supersede <old_run> --by <new_run>
    --reason ...`); a run found wrong rather than replaced is voided. This
    is what later makes "which of these hundreds of runs still count"
    answerable by a machine instead of by archaeology;
  - update the affected user notebook sections with the scientific reasoning,
    interpretation and limitations, and link the registered artifact directly.
    No hidden section stamp is required. Current full-text content review binds
    the complete notebook and dependencies to their actual bytes;
  - before folding, `nullius current` must answer cleanly for the affected
    result chain — no defective registry rows or invalid current results.
    Any remaining non-blocking finding is named in the
    adjudication with a disposition, same as any non-blocking finding.
  - This contract is machine-enforced at the fold boundary: the adjudication
    template carries a `Result registration` declaration section, and
    `scripts/gates/check_convergence_registration.py` fails closed when a
    converged cycle's declaration is missing, malformed, or does not match
    the project's traceability record — run it alongside
    `check_adjudication_completeness.py` before folding. A declared fact
    that is not on the record is a refusal, not a warning. The same gate
    verifies declared sections and result links, requires accepted current
    whole-notebook content review and executes the unscoped
    `nullius notebook check --json`. Missing launchers or `none` declarations
    do not waive that check. Historical citations expose their ledger status;
    scientific review evaluates how the notebook uses them, without English
    acknowledgment words or special section-role markers.
