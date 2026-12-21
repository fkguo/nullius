---
name: derivation-verify
description: "Verify a formula, identity, bound, sign or branch choice before relying on it. For literature reproduction, compare an independent derivation with the published expression under shared assumptions. For new claims and unresolved discrepancies, run independent blind re-derivations, compare them by mathematical equivalence and record a verification matrix. Use the multi-backend CLI or a Workflow host with a prompt-only execution capability."
---

# Derivation Verify

For reproduction of a published result, use the comparison below. For a new or disputed
claim, the executor requires at least two independent blind derivations and adjudicates
their mathematical equivalence.

## When to use

Use this skill for load-bearing identities, signs, bounds, branch choices,
estimators or limiting cases. Give each deriver one neutral question, raw
inputs and a canonical reporting format. Check that the context, filenames,
labels, hints and format reveal neither a candidate answer nor its implications.

Before dispatch, state the exact test or scientifically justified tolerance,
allowable resources, scope exclusions, estimated duration, observation interval,
retry bound and stopping condition. A tolerance that masks the failure under
test is non-diagnostic. Preserve unfinished output, count a bounded continuation
of one session once and record an unavailable reviewer explicitly.

For a substantial blind derivation of comparable scope, allow at least the main
derivation's elapsed time and account for the assigned model's speed and input
size. Observe the same executor across wait intervals. The CLI's default leaves
no hard deadline. Set an explicit limit only when the task requires one and
size it for the complete run. Use the supervisor trace or observed host status
to distinguish a healthy running lane from a confirmed failure.

### Comparing a derivation with a published expression

Derive from independently justified defining premises with the published answer and its
downstream consequences withheld. Freeze that derivation before comparing. Identify the source
version and expression, align conventions and assumptions,
and state the shared domain. If the expressions are mathematically equivalent throughout that
domain, record the equivalence and accept the reproduction of this expression. The publication
supplies the independent comparison. Stop here without commissioning another derivation;
only actual executor runs count toward a blind-derivation matrix. A transcription checks source
fidelity. Agreement at selected points or in a limit supports only those cases.

If the expressions differ, keep the discrepancy open and preserve both forms. Search for errata,
revised versions and later publications that discuss the difference. Cite any documented
correction and compare the independent derivation with the corrected expression on the same
terms. While investigating, trace which inputs and intermediate identities enter each
discrepant quantity, including indirect dependencies and cancellations. Use that map to
select a discriminating case: state where the candidate explanations predict different
results and which observation would exclude one. Agreement in a limit where the disputed
term vanishes verifies that limit alone. A discrepancy in a quantity proved independent of
a proposed cause excludes it as the sole explanation. If the available identities leave
several explanations equivalent, record which additional relation could distinguish them.

For a discrepancy that persists, use the blind derivations described below with both candidates
withheld. If they support the published result, correct the local derivation and repeat the
comparison. If they establish the local result, retain it and record the precise difference as
a possible source error, with the evidence and correction history. If the derivations remain
inconclusive, leave the expression unresolved.

## When NOT to use (use a sibling instead)

- For a critique of an existing artifact, use [review-swarm](../review-swarm/SKILL.md).
  Text similarity helps diagnose overlap. It cannot establish mathematical
  equivalence or resolve a substantive objection.
- **A source-extraction / transcription fidelity check** — does a deep-read / extraction note faithfully
  transcribe equations, numeric values, locators, and mappings from its **primary source**? → NOT a blind
  re-derivation: the answer is not re-derived, it is **compared against an external source**. Route it to
  [`review-swarm`](../review-swarm/SKILL.md)'s cross-model-family literal source-comparison reviewer (with
  the `research-integrity` *Extraction / transcription fidelity* checklist). derivation-verify reconciles
  independent re-derivations by mathematical equivalence; it does not check a note against the bytes it was
  copied from. A derivation can be internally correct while starting from the same mistranscribed source
  formula, so do not give independent derivation lanes a candidate note or expected correction as an
  unexamined premise.
- **A suspected source typo with no published correction uses both skills, in order.** First use
  `review-swarm` source extraction/fidelity to freeze the exact `PRINTED_FORM`; do not repair it.
  Then formulate a derivation claim from the quantity's definitions, domain, conventions, and neighboring
  premises, withholding both the disputed printed expression and every proposed replacement from at least
  two blind independent lanes. Exclude every later equation, summary, numerical target, or constraint
  whose derivation depends on the disputed item; feeding a downstream consequence back as a premise is a
  circular confirmation, not an independent derivation. Only after the lane outputs are frozen may the comparator test them against
  the printed form and proposed corrections. If the lanes converge uniquely to an expression that matches
  neither the printed form nor an existing proposal, register that expression as a fresh
  `PROPOSED_CORRECTION` and subject it to the same counterchecks; do not adopt it silently. A converged unique result supports the scientific status
  `independently_supported_correction`, not `published_correction` or
  `author_confirmed_correction`. If the lanes do not converge uniquely, return
  `unresolved_source_error` and do not choose a downstream formula by majority or convenience.
- **A full milestone research cycle** with drafts/gates → use [`research-team`](../research-team/SKILL.md).
- Test properties of an implementation at the intended scale and configuration
  with [numerical-reliability-gate](../numerical-reliability-gate/SKILL.md) G7
  or the [research-team](../research-team/SKILL.md) method checks. An abstract
  identity leaves its implementation and method preconditions untested.

## Whole-notebook review is a separate requirement

Use [whole-notebook content review](../review-swarm/references/notebook-content-review.md)
for the complete current human notebook and required evidence. The default
recursive profile and the declared `--evidence-manifest` profile have different
evidence delivery rules. Both require current source coverage. Historical
generated blocks remain part of the original text where present. A derivation
matrix alone cannot establish complete exposition, and notebook review alone
cannot establish blind verification.

Converged folds and final file closeout require unscoped
`nullius notebook check --json`. File and engine modes require current accepted
full-text review. `--result` scopes structure only, and `--structure-only`
checks navigation alone. Incomplete, unavailable or stale reviews leave the
requirement open.

## The blind-derivation contract and execution

Independent confirmation requires at least two evidence lanes independently constructed or derived and executed from a neutral question and raw inputs. Record method diversity, model-family diversity, execution independence and input independence separately. Same or similar methods, the same algorithm name, matching hashes or shared legitimate libraries do not by themselves disqualify a lane. Agent names, seeds, reworded prompts, copied answers and simple reruns of the original implementation do not establish independence. Different methods with contaminated input framing still fail. A fresh assessor must substantively inspect the actual steps, method preconditions, known defects and diagnostic power with exact source spans and reasons; a self-filled no-defect checkbox is insufficient. Missing, rejected, stale or non-diagnostic evidence does not count. Keep an explicit project-specific different-method risk requirement when that requirement tests a known shared failure mode.

Input independence also requires that a lane carry no operator memory.
Keep project and user instructions, previous sessions, automatic memory,
candidate solutions and the author's judgment outside the lane. Read-only
access to a whole repository can still disclose the answer.

A rigorously verified upstream premise or component may be reused within
its verified scope. For repository material, use the CLI's claim-local
[`verified_inputs`](references/contract.md#verified-inputs). Inspect the
exact selection first. The executor embeds only approved source text with
its scope and identity. The verification record goes to the examiner.
Exclude the current answer, downstream consequences and the kernel under
test even if previously accepted. A lane using a shared component can test
the new derivation conditional on it. It cannot independently verify that
component or a shared failure it leaves untested.

Inputs retain `context`, `max_iter` and atomic `claims` with `id`, `statement`, `report_format`, `method0` and `method1`. Give each claim a unique nonblank string `id`, a nonblank `statement` and a nonblank `report_format`. Use each JSON key once. The two method hints may be the same or similar. The caller audits the shared premises for answer contamination; no prior answer or downstream consequence is shown to any derivation lane, including tie-break rounds. A claim may explicitly set `requires_method_diversity: true` with a nonblank `method_diversity_risk` naming the shared failure. Each examiner copies that text into `risk` once per unordered pair and explains the test in `method_analysis`. The condition consumes fresh examiner `method_risk_assessments` with literal approval of substantively distinct actual mechanisms, the concrete risk, actual method analysis and source anchors from both lanes; differently named hints cannot satisfy it.

Set a claim's `decimal_semantics` to `exact` only when its decimal literals, including scientific notation, are exact by construction. Use `approximate` for measured or rounded inputs. With `approximate` or no declaration, the algebraic check abstains on expressions containing decimal literals. Keep the precision and uncertainty appropriate to the question.

Use `scripts/run_multi_backend.py` with the installed
[review-swarm](../review-swarm/SKILL.md) launcher. Select available families
from the applicable agents files. User restrictions remain active for direct
model specs and explicit project files. Set `DERIVER` and `COMPARATOR` to
configured family names. A single eligible model can perform two fresh
constructions. Record the resulting limit on family diversity.

```bash
python3 skills/derivation-verify/scripts/run_multi_backend.py \
  --claims claims.json --backends "family:$DERIVER" \
  --comparator "family:$COMPARATOR" --out matrix.json
```

The CLI requires an explicit pool and enforces a non-browsing route with
tool mode `none`. It rejects `--tools`, `--config` and repository-reading
derivers. Keep any source-reading comparison separate. Submitted
`native_derivations` cannot establish execution or displace actual lanes.
`workflows/derivation_verify.js` requires a trusted host-provided
`agent.blind` callback with fresh prompt-only context. A generic host with
only `agent()` reports unavailable. Use the CLI for verified file inputs.

Each lane supplies the complete written `derivation`. A short
`derivation_summary` serves only for navigation. Preserve every original
request, response and execution record. The examiner must inspect the full
material, give exact source spans and substantive reasons for each assessment,
cluster equivalent answers and recompute the result. The host checks support
for the reasons. A computer algebra check cannot override a veto or missing
assessment. A panel needs a strict majority of all requested judges for the
same eligible cluster, adjudicated answer and any required risk pair.

Read the [execution and evidence contract](references/contract.md) for
coverage, capacity, source quotations and assessment fields. Inspect every row
of `matrix`, including failed claims, `provider_refusals` and
`response_token_limits`. Require `converged` and at least two accepted
`independent_confirmations`. Only exact, unambiguous roster matches among
accepted lanes enter `cross_family_confirmations`. Missing identity remains
`unknown`. Several routes, methods or model names alone establish no
independence. Preserve original bytes and evidence before revising any input.
