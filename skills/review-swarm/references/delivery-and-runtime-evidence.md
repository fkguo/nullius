Command, script and asset paths in this reference are relative to the `review-swarm` skill directory. Markdown links are relative to this reference. Cross-section names follow the routes in [SKILL.md](../SKILL.md).

## Contract checking and incomplete reviews

`--check-review-contract` checks one explicit verdict and the corresponding report structure.
The launcher retains the original bytes and records the result in `meta.json`. A failed check
does not cause automatic backend fallback. The command may have succeeded while the review
remains ineligible for comparison, completed quorum and convergence (`excluded_contract_invalid`).

Use the standalone checker on a report with the same contract.

```bash
python3 scripts/bin/check_review_output_contract.py /path/to/report.md
```

- **Markdown** includes one `VERDICT: READY` or `VERDICT: NOT_READY` declaration.
  The verdict can precede or follow the findings. Address the six topics in the role
  template with headings or labeled values such as `Blockers: none`. A title, comments,
  numbering, emphasis and different heading levels are allowed. For READY, explicitly report
  no blockers, e.g. `none` or `No blocking issues.`. A local subheading does not end the
  Blockers section. Keep calculations in the analysis or JSON summary. When
  a reviewer writes “none” followed by a qualification, inspect it in context.
  Preserve the original. If the explanation leaves the decision unclear, ask
  the reviewer to resolve it. Count one decision for the original and any clarification.
  Quoted code and HTML comments cannot supply headings or verdicts.
- **JSON** requires a single object with unique keys, a `verdict` of `PASS` or `FAIL`, a nonblank
  string `summary` and a `blocking_issues` array. PASS requires an empty array and must agree
  with declared coverage, missing dependencies and outstanding context requests. For a notebook
  batch, complete local reading leaves joint assessment to the cross-section review. The host
  checks source identity, anchors and coverage against the actual inventory.
- The checker accepts a complete outer Markdown fence, differences in case and spacing on
  verdict tokens and Markdown headings, and emphasis around a Markdown verdict label.
  Preserve the original and use the parsed result directly. These differences cost no extra call.

Inspect `contract_errors` and the original report before deciding on a repeat. A clear negative
verdict remains a completed review when the contract is satisfied. Missing sections, contradictory
declarations or unclear blocker disposition need clarification for a formal vote. Ask the same
reviewer for the specific missing evidence or clarification within the remaining budget. If delivery
stays incomplete, document fallback or unavailability. Retain findings for investigation without
crediting the seat. The leader may never supply missing reasoning or turn ambiguous prose into a vote.

The lead must assess the arguments against the frozen sources, verify identity and independence,
and resolve disagreements. A valid shape, length or similarity score cannot establish correctness.
A short, well-grounded answer can suffice.

Read [`references/two-phase-protocol.md`](two-phase-protocol.md) when a review is run with the opt-in `--two-phase` protocol or declared review criteria (the `Two-phase review protocol` section, moved there verbatim).

Read [`references/outputs-and-runner-parity.md`](outputs-and-runner-parity.md) when locating a review's output files or weighing how the backends differ in system-prompt delivery and file access (the `Outputs` and `Runner parity notes` sections, moved there verbatim).

## Skill name note

Use `review-swarm` as the canonical external name.
Use `review-swarm` consistently during migration and in new integrations.

Capacity evidence requires an adjacent runtime observation of the actual successful invocation, including requests that fit the conservative byte bound. The local runtime binds the complete original request, actual report locator, working directory and captured bytes using its host authority; recalculating project artifact hashes cannot create that observation. Verification trusts the runtime and owning OS account, and does not authenticate provider truth or scientific correctness. Historical unsigned records remain readable, but cannot supply new capacity acceptance; they are never retrospectively signed.

Runtime observations bind the actual report location, so copying signed capture bytes cannot authenticate a new invocation elsewhere. Member episodes freeze every observed file into durable original storage before publication; successful workspace cleanup preserves subsequent verification. Records lacking these bindings remain readable and unavailable for new acceptance.

Member origin trusts the configured runner and owning host runtime: the complete runner bytes are recorded, but no runner allowlist or provider attestation is claimed. Offline or injected host execution establishes a local process/callable observation; actual provider capacity evidence requires the corresponding CLI capture. For an eligible full-access candidate, the canonical team cycle performs one fresh source assessment at final convergence with the configured assessor request/execution budgets. Postflight retains structural and isolation checks. The final consumer accepts only its current checker subprocess stdout and exit status, never a stored diagnostic verdict; each later eligible convergence check executes a fresh assessor again.

The owning account can read the authority key, including code executed by a member under that account; this authenticates against non-executing artifact tampering, not hostile same-account code. No OS sandbox or provider attestation is supplied.

The configured token window is frozen before the original reviewer subprocess starts and bound into its authenticated runtime observation. Changing historical window metadata cannot admit that receipt. Older observations without this policy remain readable and require a fresh execution for capacity acceptance.
