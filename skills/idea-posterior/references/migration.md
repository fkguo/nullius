# Reading historical assessments

Keep each original graph, beliefs, report, references and revisions in place.
A graph containing the earlier `verification_cost` and `testability_timing`
criteria is historical. It can explain the recorded assessment. It cannot
supply a new scientific posterior or evidence count. Open the existing
pages or run `render_argument_graph.py --package <original> --out <separate-html>`
with an unused output path to display the compiled graph. The renderer
refuses to overwrite an existing historical page. To recreate a detailed
page, work on an isolated copy with the Markdown and compiled inputs and
no existing HTML, manifest or old stamp.
When a historical belief table omits labels, the reader can still match
the unique exported root by its exact knowledge ID. Conflicting labels,
duplicate IDs or a mismatched graph hash prevent a fresh rendering.

For a fresh assessment, create a separate package. Declare
`__all__ = ["worth"]` and replace all seven scaffold sentences with
idea-specific propositions. Revisit the sources and distinguish evidence
of generality from evidence for a particular application. Reassess novelty
against the closest result. State the predictions that differ independently
of when, where or with what resources they might be tested. Remove resource
judgments from all evidence paths. A label change alone is insufficient.

Prefix each literal `infer()` explanation with `reader_reasoning:`. Give
every `observe()` rationale an `evidence_family`, a `correlation_model` and a
trailing anchor. For each literature observation that affects the score,
use `anchor: claim_grounding <source_link>` and the exact proposition of
one matrix entry in `gaia_anchors`. For a measured or derived result, use
`anchor: artifact <reference>`. Recheck that strong support for generality
comes from at least three distinct, independently anchored domains.
Collapse dependent observations into a single likelihood
update. Record unknowns without inventing evidence. Rebuild the source
matrix and report. Run `run_infer_and_extract.py` on the new package with
`--campaign-id`, `--node-id` and `--revision` from the new assessment.

Preserve the old references and their relationship to the new assessment.
A historical score may still carry its original `current` status in the store.
Without `assessment_scope: scientific_merit` it cannot qualify for new
ranking, sampling or promotion. The extractor binds this declaration to
the new assessment. The writer checks it against the graph and digest.
Never add the field to an earlier record by hand.
