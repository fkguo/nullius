---
name: claim-grounding
description: Active statement-support grounding for cited claims. For each claim that leans on a citation, fetch the cited source and verify its CONTENT actually substantiates the claim — recording a span-backed verdict in a claim_grounding_report_v1 artifact. Generic across domains; routes HEP claims through INSPIRE and everything else through arXiv/OpenAlex. Run at write time for any durable text that carries citations or attribution sentences (manuscripts, notes, lecture material, reading lists, notebooks, overviews), before folding cited claims into durable artifacts, and before final conclusions; attribution and priority claims (who proposed, proved, or first introduced what) are a claim type of their own, and citation-heavy deliverables end with an independent blind audit.
---

# Claim Grounding (statement-support verification)

This skill answers the one citation question that existing tooling does **not**:
**does the cited source's content actually substantiate this specific claim?**

Separate these adjacent checks:

- **(E) existence** — does the cited paper resolve? (`inspire_validate_bibliography`, resolvers, `arxiv_paper_source`, `openalex_content`)
- **(S) stance** — does the citing context support/refute the cited work? Read the original citing passage and the relevant cited result; a citation graph locates the relation but does not decide its meaning.
- **(I) identity** — whether the displayed title/authors and identifier/URL
  denote the same canonical work. This skill now consumes provider metadata or
  a `citation-triangulation` record and binds that identity before judging
  source content; bibliography formatting and dedup remain separate concerns.

What is missing is **(G) statement-support grounding**: fetching the cited source and
checking that *its text* backs the *author's assertion*. Today that is only the manual
`research-integrity` M3 step ("open the table and quote the value"). This skill makes it
an active, repeatable check that emits a structured, independently re-checkable artifact.

It is the active companion to `research-integrity` (M2 existence / M3 measurement) and the
active replacement for the static `folklore_risk_score` presence-heuristic.

## When to use

Run a grounding pass before any of:

- Writing a citation-backed or attribution sentence into any durable text — a
  manuscript section, a research note, lecture material, a reading list, a
  notebook entry, an overview. The trigger is the sentence, not the document
  type or a project lifecycle event; teaching and overview material is read and
  followed exactly like a manuscript.
- Promoting an idea card / folding claims into `research_contract.md` or `research_plan.md`.
- Requesting `nullius final-conclusions` (A5) on a run.
- Handing a claim set to `research-writer` / `referee-review`.

You may ground a subset early (e.g. during a literature pull) and a fuller pass at the
boundary. The boundary pass is the one that matters.

## Scope — which claims

Ground claims whose support rests on a citation:

- `support_type` ∈ {`literature`, `data`, `expert_consensus`} **with** `evidence_uris` → in scope.
- `calculation` → not here; numerical reproduction is the `research-harness` / numerical-grounding path.
- `llm_inference`, `assumption` → not a citation; these need their `verification_plan` executed, not a source fetched.

**Attribution and priority claims are a claim type of their own.** A sentence of
the form "X proposed / introduced / first derived / proved / showed / observed Y"
asserts who did what, beyond the content of Y, and is in scope whenever it names a
source (even implicitly, through a reference list). Ground it with the span rule and
these additions:

- The quoted span must support the **verb**. A paper that proves a relation its
  own abstract says was deduced earlier has not *proposed* it; one that applies or
  reviews a method has not *introduced* it. Record the verb class the span supports
  (proposed / derived / proved / applied / reviewed / observed) in `notes`; when the
  prose verb is stronger than the span, the verdict is `partial` at best.
- "First", "originally", "pioneering", and similar priority words require a check
  for earlier sources **before** the verdict: read the cited work's own introduction
  and reference list (`inspire_literature` mode `get_references`,
  `openalex_references`, or the Crossref reference list) and name in `notes` which
  earlier works were examined. An unexamined priority claim is `not_substantiated`.
- A result credited to one paper is checked against **that** paper, not against the
  same authors' companion or follow-up papers; a `citation_identities` match on the
  cited paper does not transfer to a sibling.
- A description of what a paper *is about* — its setting, system, regime, or method
  — is grounded against that paper's own abstract and introduction as written, not
  against the author's recollection of the group's work.

These stay `method: "text_entailment"`; the attribution-specific evidence lives in
`supporting_spans` and `notes`.

For literature-graph artifacts, treat the following as claim-like objects when they carry
interpretive content:

- edge explanations, such as "paper A extends method B" or "result X contrasts with result Y";
- figure-candidate relevance statements, such as "this extracted figure shows the effect summarized in the note";
- connected-literature sidebar summaries that assert lineage, contrast, application, or source support.

The grounding target is the statement behind the graph element, not the visual element itself.
If the edge or figure has no source locator or evidence URI, record it as ungrounded rather
than inferring support from graph proximity.

## Procedure (per in-scope claim)

1. **Route by domain.** HEP sources (`inspirehep.net`, `hep-ph/ex/th/lat`, INSPIRE recids)
   resolve through INSPIRE; everything else through arXiv/OpenAlex. (The shared helper
   `classifyEvidenceDomain(uri)` gives the same hint; override per-claim when you know better.)
2. **Bind the human-facing citation to canonical metadata.** For each
   `evidence_uri`, record the displayed title, displayed authors when present,
   displayed identifier and URL, then compare them deterministically with
   canonical provider metadata. The exact metadata response must be hash-bound;
   it may come from an authoritative retrieval, an already archived canonical
   record, or a `citation-triangulation` artifact. Archived canonical metadata
   is sufficient and does not require the network to be available again. If no
   archived record exists and authoritative retrieval is unavailable, record
   `metadata_unavailable`; a load-bearing citation cannot pass. If any displayed
   field names a different work, record `mismatch` with the exact diagnostic.
   When one work has several provider identifiers or URLs, record those exact
   alternatives in canonical `locator_aliases`; shared code deliberately does
   not guess provider-specific equivalence. When provider records disagree on
   author order or title, settle the identity by the authority order in
   `citation-triangulation` (the work's own title page or full text, then the
   publisher's deposited record, then landing pages and secondary indexes); a
   deposit or landing page may list a presenting author first.
3. **Confirm existence.** Resolve each `evidence_uri`. If a source cannot be resolved, the
   verdict for that claim is `source_unavailable` — stop, do not guess. An
   `existence_only` check leaves the content unverified even when the source
   exists. Use `text_entailment` or `numeric_match` to evaluate its content.
4. **Fetch the relevant source content** (not just the abstract when the claim is specific):

   | Domain | Fetch the cited source with |
   | --- | --- |
   | HEP | `inspire_paper_source` / `arxiv_paper_source` (+ `pdf_parse` for PDF-only); `pdg_get_measurements` / `hepdata_get_table` when the claim cites a measurement |
   | general | `openalex_content` / `arxiv_paper_source` (+ `pdf_parse` for PDF-only) |

   For repeated reads, keep the source revision and digest with the locator.
   With the combined HEP tools, pass the returned `content.arxiv_id` and
   `content.manifest_sha256` as `identifier` and `manifest_sha256` to parsing
   and bibliography checks in that project. A digest fixes the bytes. Verify
   the edition separately when the response did not identify it.

5. **Judge support against the fetched text.** Locate the passage (section / equation /
   table / figure) that bears on the claim and decide whether it substantiates the claim.
6. **Record a verdict** from: `substantiated`, `partial`, `not_substantiated`, `conflicting`,
   `source_unavailable`.

For graph figure candidates, do not use a title page, abstract, or filename as evidence that
the image is relevant. The supporting span must identify the actual result, table, figure,
equation, or discussion that the rendered asset is meant to carry.

## The non-negotiable rule: quote the span

For a `substantiated` or `partial` verdict, quote the relevant source verbatim.
For literature, each work relied on needs a span carrying its exact
`evidence_uri`, `quote` and `locator` together. Give the page, equation,
table or figure. For an unpaginated source use a section and paragraph.
Keep edition identifiers, query strings, fragment routes, revision
selectors and content digests intact. A plain section anchor may identify
another passage in the same work.
Store the source digest alongside the reading record when a URL can change.
Check the passage at that location in the cited edition. A filled-in
locator alone cannot establish what the passage says.

Keep an incomplete quotation as a draft. Missing quotations or missing
literature locations leave the claim `unverified`. A structured data record
can identify its value directly without a page number.

## Citation identity is a prior gate, not something full text can repair

A verbatim supporting span proves only that the opened source says something;
it does not prove that the title and link shown to the reader identify that
source. Every `substantiated` or `partial` entry therefore requires exactly one
derived `citation_identities` check per `evidence_uri`, with verdict `matched`.

- `mismatch` is a hard grounding failure. The shared contract downgrades a
  positive verdict to `not_substantiated` and records diagnostics such as
  `title_mismatch`, `authors_mismatch`, or `displayed_identifier_mismatch`.
  Completing a full-text claim check cannot compensate for this failure.
- `metadata_unavailable` downgrades a positive verdict to
  `source_unavailable`. Do not silently treat an unverified displayed title as
  canonical merely because its URL resolves. If `title_unresolved` appears
  or the two metadata checks disagree, compare the original title page
  with both raw titles, including signs, script positions and overbars.
  Record the page or authoritative record and its hash, use the verified
  spelling in the displayed entry, and rerun the comparison on that input.
  Preserve the original records and leave any unresolved entry unverified.
- A canonical identifier reused under two different displayed titles must
  expose at least one mismatch. Conflicting canonical metadata for the same
  identifier invalidates the report rather than allowing either record to pass.
- The stored identity verdict and diagnostics are derived from the recorded
  input at both assembly and parse time. Hand-editing `matched` into a report is
  rejected, just like hand-editing a numeric comparison verdict.

This is enforced mechanically. `assembleClaimGroundingReport` (in `@nullius/shared`,
`packages/shared/src/claim-grounding.ts`) **downgrades any span-less substantiated/partial
verdict to `not_substantiated`**, and the report parser rejects it otherwise. So a verdict
of "substantiated" with no quote is impossible to ship — by design. Quote the line, the
equation, or the exact value+uncertainty; do not paraphrase a vibe.

## Match claims: "reproduces / matches a published value" is grounded by computing, not quoting

A claim whose assertion is that **[a result] reproduces / matches / agrees with [a published
numeric value]** is a special case the span rule does **not** discharge. Quoting the published
number from its source confirms only that the *source* carries that value — it does **not**
establish that *your* result matches it. A match claim is grounded **only by computing the
claimed observable on a comparable state / regime / configuration and comparing it to the
published value numerically**; this routes to the numerical-reproduction path
(`numerical-reliability-gate` **G8**, the active compute-and-compare gate), not to a
text-entailment span. So:

- A "reproduces / matches a published value" claim whose *only* support is a span quoting the
  published number is **`not_substantiated`** — the quote grounds the source's value, not the
  agreement. A purely qualitative "same order of magnitude / same sign / right scale" claim with
  no computed comparison is likewise ungrounded.
- When the comparison **is** computed: record it structurally as a `numeric_match` entry — the
  computed (claimed) value, the source value, their stated uncertainties, and an explicit
  tolerance policy go in the entry's `numeric_comparison` field (see the numeric_match section
  below), and the comparison verdict is **recomputed from that input by the contract**, never
  taken on assertion. A difference beyond the declared tolerance gives `mismatch`, including
  differences between values of the same sign and order of magnitude. For a comparable case with
  sufficient precision, a computed `mismatch` forces a `substantiated` or `partial` grounding
  verdict to `conflicting`.
  Set the tolerance policy up front and record the comparative regime in `notes`. If the cases
  are incomparable or the published precision cannot resolve the decision, use `not_substantiated`
  for the match claim and explain which limitation applies. The comparator evaluates the numbers
  as supplied and depends on this assessment of comparability and resolution.

This is the citation-side companion of the `Scope` rule above (a bare `calculation` claim is the
`research-harness` / numerical path): a match claim wears citation clothing — it carries
`evidence_uris` to the published source — yet its support is a **computation**, so quoting the
source is necessary context but never sufficient grounding.

### Grounding a discrepancy across sources

For an analytic expression, cite the exact printed form, its version and its locator.
If an independent derivation differs, check errata, revised versions and subsequent papers.
Attribute a correction to the authors only when a cited passage supports that attribution.
Keep the original discrepancy visible. For the mathematical verdict on either expression,
use `derivation-verify` with their shared assumptions and domain.
[Published-expression verification criteria](https://github.com/fkguo/nullius/blob/main/skills/derivation-verify/SKILL.md#comparing-a-derivation-with-a-published-expression)

For each disputed quantity, use the entry's `notes` to identify the source
version and locator, the case being compared, and the definitions and inputs
that can affect that quantity. For multiple references, list the relevant input
values separately for each source and case, alongside the values actually used
in the comparison. A shared model name or citation does not establish parameter
identity. Mark inputs as documented to match, different, unknown, or inapplicable. Cite a formula or parameter table for what
it specifies and the reported result for what was calculated. When a relevant
input is missing, follow the original references, appendices, supplements,
archived materials and errata. Quote both the passage that selects the input
and its definition or table row. Record the actual value, unit, convention
and applicable case with each source version and locator. If the cited work
has several parameter sets, use only the set explicitly tied to this case.
A method citation alone leaves the choice unknown. If two passages select
different sets, preserve both and check for a correction before choosing.
For a reproduction, compare with those inputs first. Keep any later update
separate. A new prediction can start from the best applicable inputs.
Attribute a value from a related work to the target calculation
only when a source connects the two. Otherwise record it as an assumption.

State what the source can resolve. Agreement at printed precision, an estimate
read from a figure, and membership in a range covering several cases each
support a different claim. A range alone cannot identify a case-specific
value. Report the direction and size of a comparable difference at the
available resolution. Ground any proposed explanation separately from the
observation that the values differ.

## Transcription fidelity (when the claim was transcribed into a note)

When the claim you are grounding was itself **transcribed into a deep-read / extraction note**
— it carries a quoted equation, a numeric value + uncertainty, or a source locator copied from
the cited source — grounding has a second dimension beyond "does the source support the claim":
**does the note's quoted span / value / locator match the fetched source span?** A claim can be
*true* yet mis-transcribed (a flipped sign, a transposed digit, a dropped magnitude factor, a
stale locator, or a quote labeled "verbatim" after silent normalization). Compare the note's
quote/value/locator against the span you fetched in step 4:

- If the fetched span does **not** match what the note transcribed, the verdict is
  `not_substantiated` (the source does not ground the note as written), or `conflicting` if the
  source actively contradicts it — record the **fetched** span verbatim in `supporting_spans`
  so the drift is auditable, and name the mismatch in `notes`.
- A `substantiated` / `partial` verdict therefore certifies *both* that the source supports the
  claim *and* that the note transcribed it faithfully — the quoted span is the same object for
  both checks.

This is the active execution of the `research-integrity` *Extraction / transcription fidelity*
checklist (items (a)–(o)); `deep-literature-review` produces the notes this dimension grounds.

## Output — `claim_grounding_report_v1`

Emit one `claim_grounding_report_v1.json` for the claim set, conforming to the
`ClaimGroundingReportV1` contract in `@nullius/shared`
(`packages/shared/src/claim-grounding.ts` — the single source of truth for the shape).
Use `assembleClaimGroundingReport` to derive the stored report. The following
outline shows one entry in the cited subset. Replace the example metadata
with the actual record and its digest. Never copy a stored decision into a
fresh entry without checking its source again.

```json
{
  "version": 1,
  "generated_at": "<ISO-8601 UTC>",
  "source_ref": "<where the claims came from>",
  "claims": [
    {
      "claim_index": 0,
      "claim_binding_sha256": "<derived by assembly>",
      "claim_text": "...",
      "support_type": "literature",
      "evidence_uris": ["https://doi.org/10.1000/example.123"],
      "citation_identities": [
        {
          "input": {
            "evidence_uri": "https://doi.org/10.1000/example.123",
            "displayed": {
              "title": "A canonical study",
              "authors": ["A. Author"],
              "identifier": "doi:10.1000/example.123",
              "url": "https://doi.org/10.1000/example.123"
            },
            "canonical": {
              "title": "A Canonical Study",
              "authors": ["Alice Author"],
              "identifier": "doi:10.1000/example.123",
              "url": "https://doi.org/10.1000/example.123",
              "provenance": {
                "kind": "archived_canonical_metadata",
                "provider": "canonical-index",
                "record_ref": "project://evidence/record-123.json#sha256:0000000000000000000000000000000000000000000000000000000000000000",
                "record_sha256": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
              }
            }
          },
          "verdict": "matched",
          "diagnostics": []
        }
      ],
      "domain": "general",
      "method": "text_entailment",
      "verdict": "substantiated",
      "verification_status": "verified",
      "supporting_spans": [
        { "evidence_uri": "https://doi.org/10.1000/example.123", "quote": "The evaluated result satisfies the stated criterion.", "locator": "Results" }
      ],
      "notes": "the displayed citation and source content were checked separately"
    }
  ],
  "summary": { "total": 1, "by_verdict": { "...": 0 }, "grounding_risk_score": 0.0 }
}
```

For each source with a stable `claim_id`, retain that ID. For an idea card,
the exact statement, support type and complete set of evidence URIs identify
the claim. Number the cited subset from zero with no gaps or duplicates.
The derived `claim_binding_sha256` also covers the source reference, metadata
records, verdict, method, supporting spans and numeric input. It detects
edits to a stored record. It cannot authenticate a source or detect a
server replacing content behind an unchanged URI.

Keep older unbound reports in their original location. The safe parser
returns `ok: false` with `history_only` for inspecting an unbound report.
Do not apply its verdicts. Recheck the cited sources before writing a new
decision in a separate report.

- **Do not set `verification_status` yourself.** It is derived from the verdict by the
  contract (`substantiated`→`verified`, `conflicting`→`falsified`, everything else→`unverified`).
  A failed-to-support citation is `unverified`, not `falsified` — only an active source
  contradiction (`conflicting`) falsifies a claim.
- `grounding_risk_score` (0..1, higher = riskier) is computed from the verdicts; surface it
  next to the boundary-crossing action.
- **Do not set citation-identity verdicts yourself.** Supply the identity input;
  `assembleClaimGroundingReport` derives `matched` / `mismatch` /
  `metadata_unavailable`, and the parser recomputes the same result.
- Every `supporting_spans[].evidence_uri` must name one of the entry's
  `evidence_uris`; text copied from another source cannot ground this citation.

## Writing back into the claims

`verification_status` and `verification_notes` are schema-allowed idea-card claim fields.
The pure helper `applyGroundingToClaims(claims, report)` first validates the
whole report and matches every in-scope claim exactly once. Reordering is
safe. An edited statement, changed type or source, missing entry, duplicate
or out-of-range index rejects the whole update. The ordinal describes the
original cited subset and cannot transfer a verdict to another statement.
An early review of a subset applies only to that subset. Leave original
calculations, assumptions and inferences to their own checks.

The helper returns a copy updated only in those two verification fields.
Write a separate grounded copy by default and preserve the original card,
including immutable handoff materials.

## numeric_match — grounding a numeric claim by computed comparison

Use `method: "numeric_match"` when the core assertion of the claim IS a number — a measured
value, an interval bound, a ratio, a coefficient — and the cited source carries a comparable
number. When the number is incidental context to a textual assertion, stay with
`text_entailment`.

Procedure, on top of the per-claim procedure above:

1. **Locate the source value** through the same domain routing. HEP measurement values
   resolve via `pdg_get_measurements` / `hepdata_get_table` (or the cited paper's own
   table); everything else via the fetched paper's tables / text. The supporting span MUST
   quote the source's number verbatim — value, uncertainty, and locator. The span rule
   applies to numeric_match entries unchanged: no quoted source-value context, no
   substantiated/partial verdict.
2. **Bring both sides to the same units and conventions first.** The comparison helper
   performs NO unit or convention conversion — converting units, scale factors, and
   sign/normalization conventions is your job before recording the comparison. On a
   surprising `mismatch`, audit for a unit or convention difference before anything else.
3. **Record the comparison** in the entry's `numeric_comparison.input`: claimed value with
   its stated uncertainty, source value with its stated uncertainty, and an EXPLICIT
   tolerance policy (`absolute`, `relative`, or `uncertainty_multiple`). If the source
   states an uncertainty you MUST transcribe it — omitting a stated uncertainty widens what
   the check can excuse, and the verbatim span quoting the value makes the omission
   auditable. When neither side genuinely states an uncertainty, you must say so
   explicitly: set `no_stated_uncertainty: true` in the input — a tolerance-based
   confirmation without uncertainties and without that attestation comes back
   `incomparable`, so silent omission can never confirm. Attesting falsely (the span shows
   an uncertainty right next to the value) is fabrication on the same level as a fake
   verbatim quote.
4. **Let the contract derive the verdict.** `compareNumericClaim` (in
   `@nullius/shared`, `packages/shared/src/numeric-claim-match.ts`) recomputes the
   comparison verdict and details from the recorded input at both assembly and parse time;
   a hand-written comparison verdict the input does not reproduce is rejected. Machine-readable
   details record the actual deviation, the tolerance applied, and the decision path.

### Choosing the tolerance honestly

- **Statistical compatibility** ("this result agrees with the published value"): use
  `uncertainty_multiple` with a small multiple (conventionally two to three).
- **Transcription fidelity** ("the source carries this exact number"): use `absolute` or
  `relative` at the rounding precision of the quoted digits.
- **A tolerance wider than five times the combined uncertainty is non-diagnostic** and the
  comparison comes back `incomparable`, never `within_tolerance`: an acceptance window that
  would also pass values decisively different from the source value certifies nothing. This
  is the falsification philosophy of the numerical-reliability gate applied to claim
  grounding — a check too coarse to fail is not a check. The guard blocks confirmation
  only: a difference beyond even an over-wide tolerance is still a `mismatch` (a weak test
  can falsify; it cannot corroborate).
- A claim asserting only loose, order-of-magnitude agreement between precisely-known values
  remains `not_substantiated` if the tolerance is non-diagnostic. Explain the limitation in
  `notes` or revise the claim and run a diagnostic comparison under the revised rule.
  Use `text_entailment` when the claim attributes a qualitative characterization explicitly
  stated by the source.
- With no uncertainty stated on either side the guard has no scale to judge against, so
  confirmation additionally requires the explicit `no_stated_uncertainty: true` attestation
  (see step 3); the result is then `within_tolerance` with decision path
  `within_tolerance_no_uncertainty` — treat it as the weaker footing it is. Without the
  attestation the comparison is `incomparable` (`uncertainty_not_attested`). An exact
  equality of the two numbers needs no attestation — there is no tolerance window to
  gerrymander — and a beyond-tolerance `mismatch` is never blocked either.

### Verdict coupling (mechanical, enforced at assembly and parse)

| Comparison verdict | Effect on the grounding verdict |
| --- | --- |
| `exact` / `within_tolerance` | `substantiated` allowed (the span rule still applies) |
| `mismatch` | `substantiated`/`partial` impossible — downgraded to `conflicting` |
| `incomparable` | `substantiated` impossible — downgraded to `not_substantiated`; `partial` stays available |
| no comparison recorded | `substantiated`/`partial` impossible — downgraded to `not_substantiated` |

A `mismatch` never mechanically upgrades a verdict the agent already marked negative
(`not_substantiated` stays), because a mismatch can stem from a caller-side unit or
convention error — falsification of the claim remains the agent's judgment, taken with the
recorded deviation in view.

Entry shape as YOU supply it to `assembleClaimGroundingReport` (one `numeric_match` entry;
the domain/routing follows the claim's source exactly as in the main procedure — this
example uses the general route). Include the source's `citation_identities`
input as well. The excerpt below shows the comparison fields.

```json
{
  "claim_index": 0,
  "claim_text": "An independent estimate of 1.2 with uncertainty 0.1 is statistically compatible with the cited measurement in the same units.",
  "support_type": "literature",
  "evidence_uris": ["https://doi.org/10.1000/example"],
  "domain": "general",
  "method": "numeric_match",
  "verdict": "substantiated",
  "supporting_spans": [
    { "evidence_uri": "https://doi.org/10.1000/example", "quote": "we obtain 1.19 +- 0.05", "locator": "Table 2" }
  ],
  "numeric_comparison": {
    "input": {
      "claimed_value": 1.2,
      "claimed_uncertainty": 0.1,
      "source_value": 1.19,
      "source_uncertainty": 0.05,
      "tolerance": { "kind": "uncertainty_multiple", "multiple": 2 }
    }
  }
}
```

Here the source reports 1.19 with uncertainty 0.05. Record the independent estimate and the basis for combining independent uncertainties separately. When transcribing the source, check the central value, uncertainty, units and conventions individually. Even an `exact` central-value comparison can coexist with a miscopied uncertainty. A tolerance test only addresses compatibility.

Do not hand-write `numeric_comparison.verdict` or `details` — supply only the `input` as
above and let `assembleClaimGroundingReport` derive them. The assembled report then carries
the derived `verdict` plus a full `details` object (signed/absolute/relative deviation,
combined uncertainty, sigma distance, the tolerance applied, the machine-readable
`decision_path`, and a `reason`); the parser rejects a recorded verdict or decision path
that the recorded input does not reproduce. All numeric scalars stored in the report must
be finite — NaN/Infinity do not survive JSON and are rejected at validation.

## Final step for citation-heavy deliverables: an independent blind audit

Metadata checks cannot see a wrong verb, a result credited to the wrong paper by
the same authors, or a misdescribed setting, and the author's own re-read tends to
confirm the author. For a deliverable whose substance is a reference list or a
citation-driven narrative — a reading list, lecture material, an overview, a
review's reference section — finish with an audit
by a reviewer who receives **only the files**, never the author's verification
claims, reports, or conclusions, and who preferably runs on a different model
family (`review-swarm`: `review_one.py` with the deliverable as `--artifact`, or
`run_multi_task.py` with non-host `--models`). The reviewer re-fetches a sample of
entries and re-reads each attribution sentence against the cited source. Record
its verdict next to the triangulation and grounding reports, and resolve its
findings before reporting verification. Verification claims in internal records
or the final conversation cite the reports (`research-integrity` M2). Keep
internal paths and verification-process claims out of ordinary deliverables;
include verification material only when the recipient explicitly requests it,
and refer to report filenames or links they can access.

## What this skill is NOT

- Not a re-implementation of any provider tool. The tool names above point at existing
  `inspire_*` / `openalex_*` / `arxiv_*` / `pdg_*` / `hepdata_*` / `pdf_*` capabilities;
  this skill decides which to call per claim and turns their output into a grounded verdict.
- Not a replacement for `citation-triangulation`. Triangulation establishes
  cross-provider metadata agreement; the identity rule here additionally binds
  that canonical metadata to the title/authors/identifier/URL actually displayed
  in the consuming citation.
- Not a replacement for the A5 / final-conclusions gate or for `research-integrity`. It makes
  M2/M3 active and produces the artifact those disciplines otherwise record by hand.
- Not a way to mark a claim grounded without a source quote — see the span rule.
