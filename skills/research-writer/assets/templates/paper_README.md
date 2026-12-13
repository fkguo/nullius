# Paper workspace

This is a blank format template. It contains no selected results, derivations,
figures, source-supported claims, or scientific review.

Read the project's `research_notebook.md`, `research_contract.md`, relevant
literature passages and run artifacts. Write the manuscript in `main.tex` or
section files actually included by it. Select the structure and evidence for the
research question. Keep the notebook as the complete, readable research record;
a paper is a purposeful synthesis of that record.

Show quantitative literature comparisons in a table or figure, including
unresolved differences. For a small table give the reference and calculated
values, signed difference and resolution. Compare curves at common coordinates
with units and uncertainties. Separate unlike conditions and label updated
inputs. Check every value and the rendered display before inclusion. Reuse
checked data for layout changes. New research without a reference comparison
does not require a reproduction.

Before delivery, review the actual manuscript against the sources and results,
resolve substantive findings, run the applicable cross-reference, result
traceability and figure display checks, and read their reports. Refer to the
installed research-writer skill for the commands and report contracts.

For a PDF with result figures, use the research-writer direct build
(`check_result_traceability.py --root /path/to/paper --compile main.tex`)
or check the consumer's current build with `--build-receipt`.
A static check leaves compiled figures pending. Inspect the final PDF.

For other manuscripts, build when a PDF is needed with a configured toolchain.

```bash
latexmk -pdf main.tex
```

`export_manifest.json` initially records `blank_scaffold` and `not_run`; those
values are not scientific acceptance or compilation success. The external
`paper_manifest.json` workflow is available when another producer supplies that
contract. At handoff, explicitly include the current PDF and any additional
source dependencies in the project export, inspect the copied deliverables, and
link the readable result to the user. A manifest alone is not delivery.
